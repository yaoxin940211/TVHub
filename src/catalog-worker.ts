import { setTimeout as sleep } from 'node:timers/promises'
import { resumeChanges } from './catalog-changes.ts'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { reader, type CatalogRequests } from './catalog-query.ts'
import { updateSearch } from './search-index.ts'
import { applyMaintenance } from './maintenance.ts'
import { reason } from './network.ts'

const { file, writer, indexed, pressure, interactive } = workerData
const load = new Int32Array(pressure)
const level = () => Atomics.load(load, 0)
const db = new DatabaseSync(file, { readOnly: !writer })
db.exec(
  'PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA cache_size=-49152; PRAGMA synchronous=NORMAL',
)
const queries = reader(db)
const port = parentPort!
let serial = Promise.resolve()
async function foreground(data: Parameters<typeof applyMaintenance>[1]) {
  const until = Date.now() + 5000
  for (;;) {
    try {
      return await applyMaintenance(db, data, level)
    } catch (e: any) {
      // SQLite's built-in long backoff often skips the short gaps
      // between catalog batches. Keep the retry local to this worker.
      if (![5, 6].includes(e.errcode) || Date.now() > until) throw e
      await sleep(2)
    }
  }
}
port.on('message', async ({ id, type, data }) => {
  try {
    let result: unknown
    if (interactive) {
      if (type !== 'maintain' || !['progress', 'checked'].includes(data.action)) throw Error('无效的播放写入')
      const task = serial.then(() => foreground(data))
      serial = task.then(
        () => {},
        () => {},
      )
      result = await task
    } else if (type === 'maintain' && writer)
      result = await applyMaintenance(db, data, level, (progress) => port.postMessage({ id, progress }))
    else {
      db.exec('BEGIN')
      try {
        result = queries[type as keyof CatalogRequests](data)
      } finally {
        db.exec('ROLLBACK')
      }
    }
    port.postMessage({ id, result })
  } catch (e) {
    port.postMessage({ id, error: reason(e) })
  }
})
const changingQuery =
  writer && indexed && db.prepare("SELECT 1 FROM sqlite_master WHERE name='vod_changes'").get()
    ? db.prepare('SELECT 1 FROM vod_changes LIMIT 1')
    : undefined
function indexBatch() {
  let delay = 2500
  try {
    const busy = level()
    const changing = changingQuery?.get()
    if (updateSearch(db, changing ? (busy ? 112 : 384) : busy ? 48 : 144)) delay = busy ? 24 : 2
  } catch (e) {
    console.warn('全文索引暂缓', reason(e))
    delay = 30000
  }
  setTimeout(indexBatch, delay).unref()
}
if (interactive) db.exec('PRAGMA busy_timeout=4; PRAGMA wal_autocheckpoint=0; PRAGMA cache_size=-8192')
else if (writer) {
  db.exec('PRAGMA cache_size=-98304; PRAGMA wal_autocheckpoint=32768; PRAGMA journal_size_limit=134217728')
  void resumeChanges(db, level).catch((e) => console.warn('来源变更恢复失败', reason(e)))
  if (indexed) indexBatch()
  setInterval(() => {
    try {
      db.exec('PRAGMA wal_checkpoint(PASSIVE)')
    } catch {}
  }, 60000).unref()
}
