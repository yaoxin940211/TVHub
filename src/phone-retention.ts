import type { DatabaseSync } from 'node:sqlite'
import { lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import { downloadOptions, type MediaItem } from './download-catalog.ts'
import { defaultPhoneHours, validPhoneHours, type PhoneDownload } from './shared/phone.ts'

export const marker = '.tvhub-phone'
export const folderPattern = /^merge-[a-zA-Z0-9]{6}$/

export function phoneRetentionHours(db: DatabaseSync) {
  const value = db.prepare('SELECT hours FROM phone_settings WHERE id=1').get()?.hours
  return validPhoneHours(value) ? value : defaultPhoneHours
}

type Ready = {
  owner: string
  device: string
  item: MediaItem
  expires: number
  mode: PhoneDownload['mode']
  dir?: string
  bytes: number
}

// 只记录已就绪任务的片库标识、浏览器摘要和临时目录名。重启时重新签发下载凭据。
export function storeReady(db: DatabaseSync, job: Ready) {
  const { item, dir } = job
  const result = db
    .prepare(
      `INSERT INTO phone_ready(owner,device,film,part,fingerprint,mode,folder,bytes,expires)
    VALUES(?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      job.owner,
      job.device,
      item.film,
      item.path,
      item.fingerprint,
      job.mode,
      dir ? basename(dir) : null,
      job.bytes,
      job.expires,
    )
  return Number(result.lastInsertRowid)
}

export function forgetReady(db: DatabaseSync, id: number) {
  db.prepare('DELETE FROM phone_ready WHERE id=?').run(id)
}

export function restoreReady(
  db: DatabaseSync,
  root: string,
  now: number,
  saved: (item: MediaItem) => string | undefined,
) {
  const jobs: (Ready & { id: number })[] = []
  const folders = new Map<string, string>()
  const catalog = new Map<string, Map<string, MediaItem>>()
  db.prepare('DELETE FROM phone_ready WHERE expires<=?').run(now)
  for (const row of db.prepare('SELECT * FROM phone_ready ORDER BY id').all()) {
    const id = Number(row.id)
    const { mode, owner, device, folder } = row
    const bytes = Number(row.bytes)
    const film = String(row.film)
    const parts = catalog.get(film) ?? downloadOptions(db, film)
    catalog.set(film, parts)
    const item = parts.get(String(row.part))
    if (
      !item ||
      item.fingerprint !== row.fingerprint ||
      typeof owner !== 'string' ||
      typeof device !== 'string' ||
      (mode !== 'merge' && mode !== 'mp4' && mode !== 'direct' && mode !== 'saved') ||
      (mode === 'saved' && !saved(item))
    ) {
      forgetReady(db, id)
      continue
    }
    let dir: string | undefined
    if (mode === 'merge' || mode === 'mp4') {
      if (
        typeof folder !== 'string' ||
        !folderPattern.test(folder) ||
        !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()
      ) {
        forgetReady(db, id)
        continue
      }
      dir = join(root, folder)
      const output = join(dir, 'video.mp4')
      const file =
        lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
        lstatSync(join(dir, marker), { throwIfNoEntry: false })?.isFile() &&
        lstatSync(output, { throwIfNoEntry: false })
      if (
        !file ||
        !file.isFile() ||
        !bytes ||
        file.size !== bytes ||
        (folders.has(item.fingerprint) && folders.get(item.fingerprint) !== dir)
      ) {
        forgetReady(db, id)
        continue
      }
      folders.set(item.fingerprint, dir)
    }
    jobs.push({ id, owner, device, item, mode, bytes, dir, expires: Number(row.expires) })
  }
  return jobs
}
