import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { DatabaseSync } from 'node:sqlite'
import { isIP } from 'node:net'
import { openEvidence } from './route-evidence.ts'
import type { MediaExit } from './shared/egress.ts'
import type { Express } from 'express'
import { activities, routes, type Exit, type Subject, type ExitPage, type ExitRow } from './shared/egress.ts'

const subject = new AsyncLocalStorage<Subject>()
export function withMedia<T>(info: Subject, task: () => T) {
  // 不把上游地址、下载任务或播放凭据带入统计上下文。
  return subject.run({ kind: info.kind, name: info.name, line: info.line }, task)
}

const recent = 30000
const day = 86400000
const pageSize = 25
const clean = (value: string) =>
  value
    .replace(/https?:\/\/\S+/gi, '[地址]')
    .replace(/[\r\n]/g, ' ')
    .slice(0, 160)

type Attempt = { port: number; bytes: number; row?: ExitRow; received?: boolean; onData?: () => void }
const active = new AsyncLocalStorage<Attempt>()
let store: ReturnType<typeof openEgress> | undefined

// 连接池复用时，收包回调可能运行在另一请求的异步上下文中，用 undici 请求对象关联。
function observeRequests(touch: (row: ExitRow) => void) {
  const requests = new WeakMap<object, Attempt>()
  const success = new WeakSet<object>()
  const hooks: Record<string, (event: any) => void> = {
    'undici:request:create': ({ request }) => {
      const attempt = active.getStore()
      if (attempt) requests.set(request, attempt)
    },
    'undici:client:sendHeaders': ({ request, socket }) => {
      const attempt = requests.get(request)
      if (attempt) attempt.port = socket.localPort || 0
    },
    'undici:request:headers': ({ request, response }) => {
      if (requests.has(request) && response.statusCode >= 200 && response.statusCode < 300)
        success.add(request)
    },
    'undici:request:bodyChunkReceived': ({ request, chunk }) => {
      const attempt = requests.get(request)
      if (!attempt) return
      if (!attempt.received && chunk.byteLength && success.has(request)) {
        attempt.received = true
        attempt.onData?.()
      }
      if (!attempt.row) attempt.bytes += chunk.byteLength
      else {
        attempt.row.bytes += chunk.byteLength
        attempt.row.port = attempt.port
        touch(attempt.row)
      }
    },
  }
  for (const [name, hook] of Object.entries(hooks)) channel(name).subscribe(hook)
  return () => {
    for (const [name, hook] of Object.entries(hooks)) channel(name).unsubscribe(hook)
  }
}

export function outsideMedia<T>(task: () => T) {
  return active.exit(task)
}

// 一个逻辑请求可包含两次出口尝试。只持有入口域名，不记录路径或签名参数。
export function routeEvidence(url: string) {
  const info = subject.getStore()
  const recorder = store
  if (!info || !recorder) return
  const host = new URL(url).hostname.replace(/\.$/, '')
  if (!host || host.length > 253 || host.startsWith('[') || isIP(host)) return
  const name = clean(info.name)
  const line = clean(info.line)
  let denied: MediaExit | undefined
  return {
    preferred: recorder.evidence.preferred(host),
    deny(route: MediaExit) {
      denied = route
      if (store === recorder) recorder.evidence.note(host, name, line, route, 'deny')
    },
    received(route: MediaExit, signal: AbortSignal) {
      if (store !== recorder || signal.aborted) return
      recorder.evidence.note(host, name, line, route, denied && denied !== route ? 'paired' : 'ok')
    },
  }
}

export function beginAttempt(route: Exit, reason: string) {
  const info = subject.getStore()
  const recorder = store
  if (!info || !recorder) return
  const attempt: Attempt = { port: 0, bytes: 0 }
  const start = Date.now()
  return {
    run: <T>(fn: () => T) => active.run(attempt, fn),
    finish(error = '', onData?: () => void) {
      if (store !== recorder) return
      attempt.row = recorder.record(info, route, reason, error, start, attempt)
      if (attempt.received) onData?.()
      else attempt.onData = onData
    },
  }
}

export function openEgress(app: Express, path: string, ranges?: string[]) {
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS egress (
      id TEXT PRIMARY KEY, kind TEXT, name TEXT, line TEXT, route TEXT, reason TEXT, error TEXT,
      start INTEGER, updated INTEGER, requests INTEGER, bytes INTEGER, port INTEGER);
    CREATE INDEX IF NOT EXISTS egress_updated ON egress(updated DESC);`)
  const save = db.prepare('INSERT OR REPLACE INTO egress VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
  const evidence = openEvidence(db)
  const hot = new Map<string, ExitRow>()
  const pending = new Set<ExitRow>()
  function touch(row: ExitRow) {
    row.updated = Date.now()
    pending.add(row)
  }
  function record(
    info: Subject,
    route: Exit,
    reason: string,
    error: string,
    start: number,
    attempt: Attempt,
  ) {
    const fields = { kind: info.kind, name: clean(info.name), line: clean(info.line), route, reason, error }
    const key = JSON.stringify(fields)
    let row = hot.get(key)
    // 同一影片连续请求分片时合并计量，长时间播放每小时另起一条。
    if (!row || Date.now() - row.updated >= recent || start - row.start >= 3600000) {
      row = { ...fields, id: randomUUID(), start, updated: start, requests: 0, bytes: 0, port: 0 }
      hot.set(key, row)
    }
    row.requests++
    row.bytes += attempt.bytes
    row.port = attempt.port
    touch(row)
    return row
  }
  const stop = observeRequests(touch)
  let cleanup = 0
  function flush() {
    const now = Date.now()
    for (const [key, row] of hot) if (now - row.updated >= recent) hot.delete(key)
    if (now >= cleanup) {
      evidence.cleanup(now)
      db.prepare('DELETE FROM egress WHERE updated < ?').run(now - 30 * day)
      cleanup = now + 3600000
    }
    if (!pending.size && !evidence.pending.size) return
    db.exec('BEGIN')
    try {
      for (const r of pending)
        save.run(
          r.id,
          r.kind,
          r.name,
          r.line,
          r.route,
          r.reason,
          r.error,
          r.start,
          r.updated,
          r.requests,
          r.bytes,
          r.port,
        )
      evidence.flush()
      db.exec('COMMIT')
      evidence.pending.clear()
      pending.clear()
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function persist() {
    try {
      flush()
    } catch {
      if (pending.size > 4096) pending.clear()
      console.warn('出口历史暂时无法写入')
    }
  }
  persist()
  const timer = setInterval(persist, 2000).unref()
  process.once('exit', persist)
  evidence.install(app, flush)
  app.get('/api/admin/egress', (req, res) => {
    const { q, route, kind, period } = req.query
    const window = period === '30' ? 30 * day : period === '7' ? 7 * day : period === '1' ? day : recent
    const page = Math.max(1, Math.min(1000000, Math.floor(Number(req.query.page) || 1)))
    const args: (string | number)[] = [Date.now() - window]
    let where = ' FROM egress WHERE updated>=?'
    if (typeof kind === 'string' && activities.some((k) => k === kind)) {
      where += ' AND kind=?'
      args.push(kind)
    }
    if (typeof q === 'string' && q.trim()) {
      where += " AND instr(lower(name||' '||line),lower(?))>0"
      args.push(q.trim().slice(0, 120))
    }
    if (req.query.switched === '1') where += " AND reason LIKE '切换%'"
    try {
      flush()
      const traffic = { primary: 0, fallback: 0, default: 0 }
      const requests = { primary: 0, fallback: 0, default: 0 }
      const selected = typeof route === 'string' && Object.hasOwn(routes, route) ? route : ''
      let total = 0
      // 拓扑保留其他出口的流量，切换出口只影响下方的明细和分页。
      for (const stat of db
        .prepare(
          'SELECT route,count(*) AS n,sum(bytes) AS bytes,sum(requests) AS requests' +
            where +
            ' GROUP BY route',
        )
        .all(...args)) {
        traffic[stat.route as Exit] = Number(stat.bytes)
        requests[stat.route as Exit] = Number(stat.requests)
        if (!selected || stat.route === selected) total += Number(stat.n)
      }
      if (selected) {
        where += ' AND route=?'
        args.push(selected)
      }
      const rows = db
        .prepare('SELECT *' + where + ' ORDER BY updated DESC,rowid DESC LIMIT ? OFFSET ?')
        .all(...args, pageSize, (page - 1) * pageSize) as unknown as ExitRow[]
      res.json({ rows, total, traffic, requests, ranges, pageSize } satisfies ExitPage)
    } catch {
      res.status(503).json({ error: '出口历史暂时不可用' })
    }
  })
  const instance = {
    evidence,
    record,
    close() {
      clearInterval(timer)
      process.off('exit', persist)
      stop()
      persist()
      db.close()
      if (store === instance) store = undefined
    },
  }
  store = instance
  return instance
}
