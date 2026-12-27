import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import {
  categories,
  categoryCount,
  type Category,
  type EvidencePage,
  type EvidenceRow,
  type MediaExit,
} from './shared/egress.ts'

const day = 86400000
const pageSize = 25
type Evidence = Omit<EvidenceRow, 'category' | 'preferred'> & { onlyDirect: number; onlyProxy: number }

// 只有同一请求的地区拒绝和另一出口的成功配对才能确认为单出口。
// 新的反例使旧结论失效，普通成功不会延长地区限制的有效期。
const classify = `CASE
  WHEN onlyDirect > max(proxy,denyDirect) AND onlyDirect >= $since THEN 'primary'
  WHEN onlyProxy > max(direct,denyProxy) AND onlyProxy >= $since THEN 'fallback'
  WHEN direct > denyDirect AND proxy > denyProxy AND min(direct,proxy) >= $since THEN 'both'
  WHEN direct > denyDirect AND direct >= $since THEN 'direct'
  WHEN proxy > denyProxy AND proxy >= $since THEN 'proxy'
  ELSE 'unknown' END`

export function openEvidence(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS route_evidence (
    host TEXT, name TEXT, line TEXT, direct INTEGER, proxy INTEGER, denyDirect INTEGER, denyProxy INTEGER,
    onlyDirect INTEGER, onlyProxy INTEGER, updated INTEGER, PRIMARY KEY(host,name,line));
    CREATE INDEX IF NOT EXISTS evidence_updated ON route_evidence(updated);`)
  const save = db.prepare(`INSERT INTO route_evidence VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(host,name,line) DO UPDATE SET
    direct=max(direct,excluded.direct), proxy=max(proxy,excluded.proxy),
    denyDirect=max(denyDirect,excluded.denyDirect), denyProxy=max(denyProxy,excluded.denyProxy),
    onlyDirect=max(onlyDirect,excluded.onlyDirect), onlyProxy=max(onlyProxy,excluded.onlyProxy),
    updated=max(updated,excluded.updated)`)
  const pending = new Map<string, Evidence>()
  const hints = new Map<string, { route: MediaExit; until: number }>()
  const since = Date.now() - day
  const latest = db.prepare(`SELECT host,${classify} AS category, max(onlyProxy,onlyDirect) AS at FROM (
    SELECT host,max(direct) AS direct,max(proxy) AS proxy,max(denyDirect) AS denyDirect,
    max(denyProxy) AS denyProxy,max(onlyDirect) AS onlyDirect,max(onlyProxy) AS onlyProxy
    FROM route_evidence WHERE updated>=$since GROUP BY host)`)
  for (const row of latest.all({ $since: since }))
    if (row.category === 'primary' || row.category === 'fallback')
      hints.set(String(row.host), { route: row.category, until: Number(row.at) + day })

  function preferred(host: string) {
    const hint = hints.get(host)
    if (hint && hint.until > Date.now()) return hint.route
    hints.delete(host)
  }
  function note(
    host: string,
    name: string,
    line: string,
    route: MediaExit,
    result: 'deny' | 'ok' | 'paired',
  ) {
    const key = JSON.stringify([host, name, line])
    const row = pending.get(key) ?? {
      host,
      name,
      line,
      direct: 0,
      proxy: 0,
      denyDirect: 0,
      denyProxy: 0,
      onlyDirect: 0,
      onlyProxy: 0,
      updated: 0,
    }
    const now = Date.now()
    const direct = route === 'primary'
    const hint = preferred(host)
    if (result === 'deny') {
      row[direct ? 'denyDirect' : 'denyProxy'] = now
      if (hint === route) hints.delete(host)
    } else {
      row[direct ? 'direct' : 'proxy'] = now
      if (hint && hint !== route) hints.delete(host)
      if (result === 'paired') {
        row[direct ? 'onlyDirect' : 'onlyProxy'] = now
        hints.set(host, { route, until: now + day })
      }
    }
    row.updated = now
    if (pending.size < 8192) pending.set(key, row)
  }
  function flush() {
    for (const r of pending.values())
      save.run(
        r.host,
        r.name,
        r.line,
        r.direct,
        r.proxy,
        r.denyDirect,
        r.denyProxy,
        r.onlyDirect,
        r.onlyProxy,
        r.updated,
      )
  }
  function cleanup(now: number) {
    db.prepare('DELETE FROM route_evidence WHERE updated < ?').run(now - day)
    for (const [host, hint] of hints) if (hint.until <= now) hints.delete(host)
  }
  function install(app: Express, persist: () => void) {
    app.get('/api/admin/egress/sources', (req, res) => {
      const { q, category } = req.query
      const search = typeof q === 'string' ? q.trim().slice(0, 120) : ''
      const selected =
        category === 'restricted'
          ? category
          : typeof category === 'string' && Object.hasOwn(categories, category)
            ? (category as Category)
            : undefined
      const page = Math.max(1, Math.min(1000000, Math.floor(Number(req.query.page) || 1)))
      const cutoff = Date.now() - day
      const args = { $since: cutoff, $search: search }
      const from = ` FROM (SELECT *, ${classify} AS category FROM route_evidence
        WHERE updated>=$since AND instr(lower(name||' '||line||' '||host),lower($search))>0)`
      try {
        persist()
        const counts = { direct: 0, proxy: 0, both: 0, primary: 0, fallback: 0, unknown: 0 }
        for (const r of db.prepare('SELECT category,count(*) AS n' + from + ' GROUP BY category').all(args))
          counts[r.category as Category] = Number(r.n)
        const total = selected
          ? categoryCount(counts, selected)
          : Object.values(counts).reduce((a, b) => a + b, 0)
        const filter =
          selected === 'restricted'
            ? " WHERE category IN ('primary','fallback')"
            : selected
              ? ' WHERE category=$category'
              : ''
        const params = selected && selected !== 'restricted' ? { ...args, $category: selected } : args
        const sql =
          'SELECT name,line,host,category,direct,proxy,denyDirect,denyProxy,updated' +
          from +
          filter +
          ' ORDER BY updated DESC,host,name,line LIMIT ? OFFSET ?'
        const rows = db.prepare(sql).all(params, pageSize, (page - 1) * pageSize) as unknown as EvidenceRow[]
        for (const r of rows) {
          r.preferred = preferred(r.host)
          for (const k of ['direct', 'proxy', 'denyDirect', 'denyProxy'] as const) if (r[k] < cutoff) r[k] = 0
        }
        res.json({ counts, rows, total, pageSize } satisfies EvidencePage)
      } catch {
        res.status(503).json({ error: '片源统计暂时不可用' })
      }
    })
  }
  return { preferred, note, flush, pending, cleanup, install }
}
