import type { DatabaseSync } from 'node:sqlite'
import { insertSource } from './database.ts'
import { checkUrl, reason } from './network.ts'
import { scanStore, sourceKey } from './store-scan.ts'
import type { Store } from './shared/admin.ts'

export class StoreSubscriptions {
  private jobs = new Map<number, AbortController>()
  private pending = Promise.resolve()
  constructor(
    private db: DatabaseSync,
    private sync: (id: number) => void,
  ) {}

  list() {
    const rows = this.db
      .prepare(
        `SELECT s.*,
      json_group_array(e.source) FILTER (WHERE e.source IS NOT NULL) AS sources,
      count(CASE WHEN e.kind='vod' THEN e.source END) AS vod,
      count(CASE WHEN e.kind='list' THEN e.source END) AS live
      FROM stores s LEFT JOIN store_entries e ON e.store=s.id GROUP BY s.id ORDER BY s.id`,
      )
      .all() as unknown as (Omit<Store, 'scanning' | 'sources'> & { sources: string })[]
    return rows.map((row): Store => ({
      ...row,
      sources: JSON.parse(row.sources),
      scanning: this.jobs.has(row.id),
    }))
  }

  add(title: unknown, value: unknown) {
    if (typeof value !== 'string' || !value.trim() || /\s/.test(value.trim()))
      throw Error('请填写多仓订阅地址')
    const address = checkUrl(value.trim())
    const name = (typeof title === 'string' && title.trim()) || new URL(address).hostname
    const result = this.db
      .prepare('INSERT OR IGNORE INTO stores(title,address) VALUES(?,?)')
      .run(name.slice(0, 80), address)
    if (!result.changes) throw Error('该多仓订阅已添加')
    const id = Number(result.lastInsertRowid)
    this.enqueue(id)
    return id
  }

  change(action: string, id: number) {
    const row = this.db.prepare('SELECT enabled FROM stores WHERE id=?').get(id)
    if (!row) throw Error('多仓订阅不存在')
    if (action === 'sync') {
      if (!row.enabled) throw Error('多仓订阅已停用')
      this.enqueue(id)
      return
    }
    if (action === 'remove') this.db.prepare('DELETE FROM stores WHERE id=?').run(id)
    else if (action === 'toggle') this.db.prepare('UPDATE stores SET enabled=1-enabled WHERE id=?').run(id)
    else throw Error('无效的多仓操作')
    this.jobs.get(id)?.abort()
    this.jobs.delete(id)
    if (action === 'toggle' && !row.enabled) this.enqueue(id)
  }

  syncDue() {
    for (const row of this.db
      .prepare('SELECT id FROM stores WHERE enabled=1 AND updated<=?')
      .all(Date.now() - 6 * 3600000))
      this.enqueue(Number(row.id))
  }

  idle() {
    return this.pending
  }

  close() {
    for (const job of this.jobs.values()) job.abort()
    this.jobs.clear()
  }

  // Serialize subscriptions so adding several cannot multiply the scanner's network budget.
  private enqueue(id: number) {
    if (this.jobs.has(id)) return
    const job = new AbortController()
    this.jobs.set(id, job)
    this.pending = this.pending
      .then(async () => {
        if (job.signal.aborted) return
        try {
          const { address } = this.db.prepare('SELECT address FROM stores WHERE id=? AND enabled=1').get(id)!
          const known = new Set(this.sources().keys())
          const result = await scanStore(String(address), known, job.signal)
          if (job.signal.aborted) return
          for (const added of this.save(id, result, known)) this.sync(added)
        } catch (error) {
          if (!job.signal.aborted)
            this.db
              .prepare('UPDATE stores SET updated=?,added=0,message=? WHERE id=?')
              .run(Date.now(), '扫描失败 · ' + reason(error), id)
        } finally {
          if (this.jobs.get(id) === job) this.jobs.delete(id)
        }
      })
      .catch((error) => console.warn('多仓订阅', reason(error)))
  }

  private sources() {
    const sources = new Map<string, number>()
    // NULL remembers a manual removal until the subscription is removed.
    for (const row of this.db.prepare('SELECT source_key FROM store_entries WHERE source IS NULL').iterate())
      sources.set(String(row.source_key), 0)
    for (const row of this.db
      .prepare("SELECT id,kind,address FROM sources WHERE kind IN ('list','vod')")
      .iterate())
      sources.set(sourceKey(String(row.kind), String(row.address)), Number(row.id))
    return sources
  }

  private save(id: number, result: Awaited<ReturnType<typeof scanStore>>, known: Set<string>) {
    const { entries, failed, skipped } = result
    const added: number[] = []
    const db = this.db
    db.exec('BEGIN IMMEDIATE')
    try {
      const sources = this.sources()
      const link = db.prepare(`INSERT INTO store_entries(store,source,kind,source_key) VALUES(?,?,?,?)
        ON CONFLICT(store,source_key) DO UPDATE SET source=excluded.source`)
      for (const { kind, address, title } of entries) {
        const key = sourceKey(kind, address)
        let source = sources.get(key)
        if (source === undefined && !known.has(key)) {
          if (added.length >= 30) {
            result.limited = true
            continue
          }
          source = insertSource(db, title, kind, address)
          added.push(source)
        }
        if (source) link.run(id, source, kind, key)
      }
      const message = [
        !entries.length && '未找到可用来源',
        failed && failed + ' 项加载失败或未通过验证',
        skipped && '跳过 ' + skipped + ' 项不兼容配置',
        result.limited && '达到扫描上限，部分来源未处理',
      ]
        .filter(Boolean)
        .join(' · ')
      db.prepare('UPDATE stores SET updated=?,added=?,message=? WHERE id=?').run(
        Date.now(),
        added.length,
        message,
        id,
      )
      db.exec('COMMIT')
      return added
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}
