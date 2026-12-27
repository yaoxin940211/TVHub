import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { episodeKey, type Route } from './vod.ts'
import { versionOf, compatible, type Version } from './quality.ts'

export type DownloadInfo = {
  film: string
  path: string
  source: number
  code: string
  label: string
  episode: string
  name: string
  category: string
  year: string
  version: Version
  title: string
  fingerprint: string
}
export type MediaItem = DownloadInfo & { url: string }
export type Follow = { film: string; name: string; source: number; code: string; seen: string[] }
export function mediaFingerprint(url: string) {
  return createHash('sha256').update(url).digest('hex')
}
export function episodeVersion(base: Version, label: string) {
  const detail = versionOf(label)
  const version = { ...base }
  for (const k of ['kind', 'audio', 'edition', 'resolution'] as const) if (detail[k]) version[k] = detail[k]
  return version
}
export function downloadOptions(library: DatabaseSync, film: string, onlyKey?: string) {
  const rows = library
    .prepare(
      `SELECT v.*,s.title FROM vod_visible v JOIN sources s ON s.id=v.source WHERE v.film=? AND s.enabled=1 ORDER BY v.id`,
    )
    .all(film)
  const list = new Map<string, MediaItem>()
  for (const row of rows) {
    if (onlyKey && !onlyKey.startsWith('v' + row.id + '-')) continue
    const routes: Route[] = JSON.parse(String(row.routes))
    for (const [i, line] of routes.entries()) {
      for (const [j, item] of line.episodes.entries()) {
        const ext = item.url.match(/\.(m3u8|mp4)(?:\?|$)/i)?.[1]
        if (!ext) continue
        const key = 'v' + row.id + '-' + i + '-' + j
        if (onlyKey && key !== onlyKey) continue
        const path = '/media/' + key + '.' + ext.toLowerCase()
        const base = line.version || versionOf(String(row.name), String(row.remark), line.code)
        list.set(path, {
          url: item.url,
          path,
          film,
          name: String(row.name),
          category: String(row.category || '其他'),
          year: String(row.year || ''),
          source: Number(row.source),
          code: line.code || String(i),
          label: item.label,
          episode: item.key || episodeKey(item.label),
          title: row.name + ' · ' + item.label + ' · ' + row.title,
          version: episodeVersion(base, item.label),
          fingerprint: mediaFingerprint(item.url),
        })
      }
    }
  }
  return list
}
export function resolveDownload(
  items: Map<string, MediaItem>,
  job: Partial<DownloadInfo> & { fingerprint: string },
  alternate = false,
) {
  const direct = items.get(job.path || '')
  const sameEpisode = (item: MediaItem) =>
    !job.episode || (job.episode === item.episode && compatible(job.version, item.version))
  if (!alternate && direct?.fingerprint === job.fingerprint && sameEpisode(direct)) return direct
  const ranked = [...items.values()]
  if (!alternate) {
    const same = ranked.find((x) => x.fingerprint === job.fingerprint && sameEpisode(x))
    if (same) return same
  }
  if (!job.episode || !job.source) throw Error('播放地址已变化，无法核对旧版任务的集号')
  const versions = ranked.filter(
    (x) =>
      x.episode === job.episode &&
      compatible(job.version, x.version) &&
      (job.category !== '电影' || job.episode !== 'main' || job.version?.audio === x.version.audio),
  )
  const match = alternate
    ? versions.find(
        (x) => x.fingerprint !== job.fingerprint && (x.source !== job.source || x.code !== job.code),
      )
    : versions.find((x) => x.source === job.source && x.code === job.code)
  if (!match)
    throw Error(alternate ? '没有找到集号和版本匹配的其他来源' : '所选来源或版本已变化，请检查来源或换源重试')
  return match
}
export function findUpdates(follow: Follow, items: Map<string, MediaItem>) {
  const seen = new Set(follow.seen)
  return [...items.values()].filter((item) => {
    if (
      item.source !== follow.source ||
      item.code !== follow.code ||
      item.version.kind ||
      seen.has(item.episode) ||
      /^n\d+-\d+$/.test(item.episode)
    )
      return false
    seen.add(item.episode)
    return true
  })
}
