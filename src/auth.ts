import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { writeFileSync, rmSync } from 'node:fs'
import express, { type Express, type Request } from 'express'
import { db } from './library.ts'

const initial = 'data/initial-admin.txt'
const sessions = new Map<string, number>()
const failures = new Map<string, { count: number; until: number }>()
function setPassword(password: string) {
  const salt = randomBytes(16).toString('hex')
  db.prepare('INSERT OR REPLACE INTO admin VALUES(1,?,?)').run(salt, scryptSync(password, salt, 64))
  sessions.clear()
}
function verify(password: unknown) {
  if (typeof password !== 'string' || password.length > 128) return false
  const row = db.prepare('SELECT * FROM admin WHERE id=1').get()!
  return timingSafeEqual(scryptSync(password, row.salt as string, 64), row.hash as Uint8Array)
}
function token(req: Request) {
  return req.headers.cookie?.match(/(?:^|;\s*)tvhub=([a-f0-9]{64})(?:;|$)/)?.[1] || ''
}
export function installAuth(app: Express) {
  db.exec('CREATE TABLE IF NOT EXISTS admin(id INTEGER PRIMARY KEY,salt TEXT,hash BLOB)')
  if (!db.prepare('SELECT 1 FROM admin').get()) {
    const pass = randomBytes(15).toString('base64url')
    writeFileSync(
      initial,
      '账号 admin\n初始密码 ' + pass + '\n建议登录后立即修改密码，修改后此文件将自动删除。\n',
      { mode: 0o600 },
    )
    setPassword(pass)
  }
  setInterval(() => {
    for (const [key, t] of sessions) if (t < Date.now()) sessions.delete(key)
    for (const [ip, f] of failures) if (f.until < Date.now()) failures.delete(ip)
  }, 60000).unref()
  app.use('/api/admin', (req, res, next) => {
    if (
      req.method !== 'GET' &&
      (req.get('X-TVHub') !== '1' || (req.get('Origin') && req.get('Origin') !== 'http://' + req.get('host')))
    )
      return res.sendStatus(403)
    next()
  })
  app.post('/api/admin/login', express.json({ limit: '2kb' }), (req, res) => {
    const ip = req.socket.remoteAddress!,
      now = Date.now()
    let f = failures.get(ip)
    if (!f || f.until <= now) f = { count: 0, until: now + 300000 }
    if (f.count >= 8) return res.status(429).json({ error: '登录次数过多，请 5 分钟后再试' })
    if (req.body?.username !== 'admin' || !verify(req.body?.password)) {
      f.count++
      failures.set(ip, f)
      return res.status(401).json({ error: '账号或密码错误' })
    }
    failures.delete(ip)
    const value = randomBytes(32).toString('hex'),
      maxAge = 12 * 3600000
    sessions.set(value, now + maxAge)
    res
      .cookie('tvhub', value, { httpOnly: true, sameSite: 'strict', path: '/api/admin', maxAge })
      .json({ ok: true })
  })
  app.use(
    '/api/admin',
    (req, res, next) => {
      if ((sessions.get(token(req)) || 0) <= Date.now()) return res.status(401).json({ error: '请先登录' })
      next()
    },
    express.json({ limit: '2mb' }),
  )
  app.post('/api/admin/logout', (req, res) => {
    sessions.delete(token(req))
    res.clearCookie('tvhub', { path: '/api/admin' }).json({ ok: true })
  })
  app.post('/api/admin/password', (req, res) => {
    const { current, password } = req.body || {}
    if (!verify(current)) return res.status(400).json({ error: '当前密码不正确' })
    if (
      typeof password !== 'string' ||
      password.trim().length < 10 ||
      password.length > 128 ||
      password === current
    )
      return res.status(400).json({ error: '请使用 10 至 128 位新密码' })
    setPassword(password)
    rmSync(initial, { force: true })
    res.clearCookie('tvhub', { path: '/api/admin' }).json({ ok: true })
  })
}
