import express, { type Express, type Request } from 'express'
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto'
import { writeFileSync, rmSync } from 'node:fs'
import { db } from './library.ts'
import { maintenance, type Maintenance } from './catalog.ts'
import { applyMaintenance } from './maintenance.ts'

export const randomId = () => randomBytes(16).toString('hex')
export const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const initial = 'data/initial-viewer.txt'
const lifetime = 90 * 86400000
export type Viewer = { id: string; name: string }
type Stored = Viewer & { salt: string; hash: Uint8Array }
export type Progress = {
  film: string
  route: string
  episode: string
  label: string
  time: number
  duration: number
  at: number
  finished: number
}
export function viewers() {
  return db.prepare('SELECT id,name FROM viewers ORDER BY name').all() as unknown as Viewer[]
}
function setAccount(name: string, password: string, id?: string) {
  const salt = randomId(),
    hash = scryptSync(password, salt, 64)
  if (id) {
    db.prepare('UPDATE viewers SET salt=?,hash=? WHERE id=?').run(salt, hash, id)
    db.prepare('DELETE FROM viewer_tokens WHERE viewer=?').run(id)
  } else db.prepare('INSERT INTO viewers VALUES(?,?,?,?)').run(randomId(), name, salt, hash)
}
export function installViewers(app: Express) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS hub_identity(id TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS viewers(id TEXT PRIMARY KEY,name TEXT NOT NULL COLLATE NOCASE UNIQUE,salt TEXT,hash BLOB);
 CREATE TABLE IF NOT EXISTS viewer_tokens(token TEXT PRIMARY KEY, viewer TEXT REFERENCES viewers ON DELETE CASCADE,expires INTEGER);
 CREATE TABLE IF NOT EXISTS viewer_progress(viewer TEXT REFERENCES viewers ON DELETE CASCADE, film TEXT,episode TEXT,route TEXT,label TEXT,time REAL,duration REAL,at INTEGER,finished INTEGER,PRIMARY KEY(viewer,film,episode));
 CREATE INDEX IF NOT EXISTS viewer_recent ON viewer_progress(viewer,at DESC);
 `)
  if (!db.prepare('SELECT id FROM hub_identity').get()) {
    const pass = randomBytes(15).toString('base64url')
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT INTO hub_identity VALUES(?)').run(randomId())
      setAccount('home', pass)
      writeFileSync(initial, '观看账号 home\n初始密码 ' + pass + '\n可在管理后台的「客户端」中重置密码。\n', {
        mode: 0o600,
      })
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  app.post('/api/admin/viewers', (req, res) => {
    const { action, id, password } = req.body || {}
    const name = String(req.body?.name || '').trim()
    if (action === 'add') {
      if (!/^[\p{L}\p{N}_.-]{1,32}$/u.test(name) || name.toLowerCase() === 'admin')
        return res
          .status(400)
          .json({ error: '请使用 1 至 32 位文字、数字、点、下划线或短横线，不能使用 admin' })
      if (db.prepare('SELECT 1 FROM viewers WHERE name=?').get(name))
        return res.status(409).json({ error: '观看账号已存在' })
    } else if (
      !['reset', 'delete'].includes(action) ||
      typeof id !== 'string' ||
      !db.prepare('SELECT 1 FROM viewers WHERE id=?').get(id)
    )
      return res.status(400).json({ error: '请选择观看账号' })
    if (
      action !== 'delete' &&
      (typeof password !== 'string' || password.length < 10 || password.length > 128)
    )
      return res.status(400).json({ error: '密码需为 10 至 128 位' })
    if (action !== 'add' && db.prepare('SELECT name FROM viewers WHERE id=?').get(id)?.name === 'home')
      rmSync(initial, { force: true })
    if (action === 'delete') db.prepare('DELETE FROM viewers WHERE id=?').run(id)
    else setAccount(name, password, action === 'reset' ? id : undefined)
    res.json({ ok: true })
  })
  const api = express.Router()
  app.use('/api/viewer', api)
  api.use(express.json({ limit: '4kb' }), (req, res, next) => {
    if (
      req.method !== 'GET' &&
      (req.get('X-TVHub') !== '1' || (req.get('Origin') && req.get('Origin') !== 'http://' + req.get('host')))
    )
      return res.sendStatus(403)
    next()
  })
  api.post('/login', (req, res) => {
    const auth = authenticate(req, req.body?.username, req.body?.password)
    if (!auth) return res.status(401).json({ error: '观看账号或密码错误，连续失败请稍后再试' })
    res
      .cookie('tvviewer', auth.token, {
        path: '/api/viewer',
        httpOnly: true,
        sameSite: 'strict',
        maxAge: lifetime,
      })
      .json({ ok: true })
  })
  api.use((req, res, next) => {
    const token = req.headers.cookie?.match(/(?:^|;\s*)tvviewer=([a-f0-9]{64})(?:;|$)/)?.[1] || ''
    const user = identity(token)
    if (!user) return res.status(401).json({ error: '请登录观看账号' })
    res.locals = { ...res.locals, user, token }
    next()
  })
  api.post('/logout', (_req, res) => {
    revoke(res.locals.token)
    res.clearCookie('tvviewer', { path: '/api/viewer' }).json({ ok: true })
  })
  function webHistory(user: Viewer, film = '') {
    const list = recent(user.id)
    if (film && !list.some((p) => p.film === film)) {
      const row = db
        .prepare('SELECT * FROM viewer_progress WHERE viewer=? AND film=? ORDER BY at DESC LIMIT 1')
        .get(user.id, film)
      if (row) list.push(row as unknown as Progress)
    }
    return {
      user,
      history: Object.fromEntries(
        list.map((p) => [
          p.film,
          {
            route: p.route,
            episode: p.episode,
            label: p.label,
            time: p.time,
            duration: p.duration,
            at: p.at,
          },
        ]),
      ),
    }
  }
  api.get('/history', (req, res) => {
    res.json(webHistory(res.locals.user, String(req.query.film || '')))
  })
  api.post('/history/delete', async (req, res) => {
    const user = res.locals.user
    const { viewer, film } = req.body || {}
    if (viewer !== user.id || typeof film !== 'string' || !/^[a-f0-9]{24}$/.test(film))
      return res.sendStatus(400)
    const task: Maintenance = { action: 'deleteProgress', id: 0, viewer: user.id, film }
    await (maintenance(task) ?? applyMaintenance(db, task))
    res.json(webHistory(user))
  })
  api.post('/progress', async (req, res) => {
    const p = req.body
    if (
      p?.viewer !== res.locals.user.id ||
      typeof p.film !== 'string' ||
      !db.prepare('SELECT 1 FROM vod_titles WHERE film=?').get(p.film) ||
      !(await saveProgress(p.viewer, p))
    )
      return res.sendStatus(400)
    res.sendStatus(204)
  })
  return String(db.prepare('SELECT id FROM hub_identity').get()!.id)
}
const failures = new Map<string, { count: number; until: number }>()
export function authenticate(req: Request, name: unknown, pass: unknown) {
  if (typeof name !== 'string' || typeof pass !== 'string' || pass.length > 128) return
  const ip = req.socket.remoteAddress || ''
  const now = Date.now()
  for (const [key, f] of failures) if (f.until <= now) failures.delete(key)
  const f = failures.get(ip) || { count: 0, until: now + 300000 }
  if (f.count >= 10) return
  const row = db.prepare('SELECT * FROM viewers WHERE name=?').get(name.trim()) as Stored | undefined
  const hash = scryptSync(pass, row?.salt || 'unknown', 64)
  if (!row || !timingSafeEqual(hash, row.hash)) {
    f.count++
    failures.set(ip, f)
    return
  }
  failures.delete(ip)
  const token = randomBytes(32).toString('hex')
  db.prepare('DELETE FROM viewer_tokens WHERE expires<=?').run(now)
  db.prepare('INSERT INTO viewer_tokens VALUES(?,?,?)').run(digest(token), row.id, now + lifetime)
  return { user: { id: row.id, name: row.name }, token }
}
export function identity(token: string) {
  if (!/^[a-f0-9]{64}$/.test(token)) return
  return db
    .prepare(
      'SELECT id,name FROM viewers v JOIN viewer_tokens t ON v.id=t.viewer WHERE token=? AND expires>?',
    )
    .get(digest(token), Date.now()) as Viewer | undefined
}
export function revoke(token: string) {
  db.prepare('DELETE FROM viewer_tokens WHERE token=?').run(digest(token))
}
export function recent(id: string) {
  return db
    .prepare(`SELECT *,max(at) FROM viewer_progress WHERE viewer=? GROUP BY film ORDER BY at DESC LIMIT 100`)
    .all(id) as unknown as Progress[]
}
export function progress(id: string, film: string, episode: string) {
  return db
    .prepare('SELECT * FROM viewer_progress WHERE viewer=? AND film=? AND episode=?')
    .get(id, film, episode) as unknown as Progress | undefined
}
export async function saveProgress(viewer: string, p: Progress) {
  if (
    !Number.isFinite(p.time) ||
    p.time < 0 ||
    !Number.isFinite(p.duration) ||
    p.duration < 0 ||
    typeof p.episode !== 'string' ||
    !p.episode ||
    p.episode.length > 120
  )
    return false
  const done = !!p.finished || (p.duration > 0 && p.time >= p.duration - 1)
  const task: Maintenance = {
    action: 'progress',
    id: 0,
    values: [
      viewer,
      p.film,
      p.episode,
      String(p.route || '').slice(0, 60),
      String(p.label || '').slice(0, 100),
      done ? 0 : p.time,
      p.duration,
      Date.now(),
      Number(done),
    ],
  }
  return Boolean(await (maintenance(task) ?? applyMaintenance(db, task)))
}
