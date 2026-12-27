import type { DatabaseSync } from 'node:sqlite'
import { insertSource } from './database.ts'
import { checkUrl } from './network.ts'
import { batchSize, fileEntry, sourceIdentity } from './shared/source-file.ts'

export function importSources(db: DatabaseSync, input: unknown) {
  if (!Array.isArray(input) || !input.length || input.length > batchSize)
    throw Error('每批请选择 1 至 30 个来源')
  const entries = input.map((row, i) => {
    const entry = fileEntry(row, i)
    try {
      entry.address = checkUrl(entry.address)
    } catch {
      throw Error('第 ' + (i + 1) + ' 条地址无效、被屏蔽或非公网地址')
    }
    return entry
  })
  const sources: number[] = []
  const stores: number[] = []
  db.exec('BEGIN IMMEDIATE')
  try {
    const known = new Set<string>()
    for (const row of db.prepare("SELECT kind,address FROM sources WHERE kind!='inline'").iterate())
      known.add(sourceIdentity(String(row.kind), String(row.address)))
    const addStore = db.prepare('INSERT OR IGNORE INTO stores(title,address) VALUES(?,?)')
    for (const { kind, title, address } of entries) {
      if (kind === 'store') {
        const result = addStore.run(title, address)
        if (result.changes) stores.push(Number(result.lastInsertRowid))
      } else {
        const key = sourceIdentity(kind, address)
        if (known.has(key)) continue
        sources.push(insertSource(db, title, kind, address))
        known.add(key)
      }
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  const added = sources.length + stores.length
  return { sources, stores, added, skipped: entries.length - added }
}
