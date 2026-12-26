import { copyFileSync, mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { insertSource } from '../../src/database.ts'
import { applyMaintenance } from '../../src/maintenance.ts'
import { storePage } from '../../src/vod.ts'
import { downloadOptions } from '../../src/download-catalog.ts'
import { libraryPath } from '../../src/download-files.ts'
import { fixture, origin } from './media.ts'
import movies from '../fixtures/vod.json' with { type: 'json' }
import jobs from '../fixtures/downloads.json' with { type: 'json' }

export async function seedLibrary(db: DatabaseSync) {
  const now = Date.now()
  const stamp = (ms: number) => new Date(ms).toISOString().replace(/\D/g, '').slice(0, 14) + ' +0000'
  for (const guide of [false, true]) {
    const id = insertSource(
      db,
      guide ? '模拟节目单' : '模拟频道',
      guide ? 'epg' : 'list',
      origin + (guide ? '/guide.xml' : '/live.m3u'),
    )
    const text = guide
      ? fixture('guide.xml')
          .replace('{{start}}', stamp(now - 600000))
          .replace('{{end}}', stamp(now + 3600000))
      : fixture('live.m3u')
    await applyMaintenance(db, { action: 'live', id, guide, group: '地方', data: Buffer.from(text) })
  }
  db.prepare("UPDATE streams SET width=320,height=180,codec='h264',checked=?,elapsed=24,successes=1").run(now)
  db.exec("UPDATE streams SET height=0,error='模拟线路中断',failures=6 WHERE url LIKE '%/broken.m3u8'")
  const source = insertSource(db, '模拟片库', 'vod', origin + '/catalog')
  storePage(
    db,
    source,
    movies.map((movie) => ({ ...movie, vod_pic: origin + '/poster.png', vod_time: '2026-01-01 08:00:00' })),
    origin,
  )
}

// Seed the same persisted job format used after a restart, before the scheduler starts.
export function seedQueue(db: DatabaseSync) {
  const root = resolve('downloads')
  mkdirSync(root, { recursive: true })
  const store = new DatabaseSync(join(root, '.queue.db'))
  try {
    store.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY,data TEXT NOT NULL)')
    for (const [priority, entry] of jobs.entries()) {
      const film = String(db.prepare('SELECT film FROM vod WHERE name=?').get(entry.name)!.film)
      const item = [...downloadOptions(db, film).values()][0]
      const id = randomUUID()
      const file = libraryPath(item, id, '')
      if (entry.state === 'done') {
        mkdirSync(dirname(join(root, file)), { recursive: true })
        copyFileSync('demo.mp4', join(root, file))
      }
      const job = {
        ...item,
        url: undefined,
        id,
        file,
        root,
        state: entry.state,
        priority,
        done: entry.state === 'done' ? 1 : 0,
        total: 1,
        bytes: 0,
        speed: 0,
        error: entry.state === 'failed' ? '模拟网络中断' : '',
        merging: false,
        limitKB: 0,
        retries: 0,
        retryAt: 0,
      }
      store.prepare('INSERT INTO jobs VALUES(?,?)').run(id, JSON.stringify(job))
    }
  } finally {
    store.close()
  }
}
