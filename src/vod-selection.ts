import type { Source, Part } from './vod-client'
import { compatible, versionOf, type ProbeResult, type Version } from './quality'
import type { Candidate } from './playback-client'
import { isPhonePlayback } from './shared/phone'

export function variant(source: Source, part: Part) {
  const base = source.version || {}
  const specific = part.version || versionOf(part.label)
  const result: Version = { ...base }
  for (const key of ['audio', 'edition', 'kind', 'resolution'] as const)
    if (specific[key]) result[key] = specific[key]
  if (specific.hdr) result.hdr = true
  return result
}
export type Choice = Candidate & { source: Source; episode: Part }
export function choices(
  routes: Source[],
  source: Source,
  part: Part,
  results: Record<string, ProbeResult>,
  opts: { skip?: Set<string>; duration?: number; all?: boolean; last?: string } = {},
) {
  const current = variant(source, part)
  const result: Choice[] = []
  for (const candidate of routes) {
    if (opts.skip?.has(candidate.id)) continue
    const episode = candidate.episodes.find((e) => e.key === part.key)
    if (!episode) continue
    const details = variant(candidate, episode)
    const p = results[episode.path]
    const seconds = opts.duration || results[part.path]?.seconds
    if (!opts.all && !compatible(current, details, seconds, p?.seconds)) continue
    result.push({
      source: candidate,
      episode,
      path: episode.path,
      input: {
        health: candidate.health,
        probe: p,
        last: opts.last === candidate.id,
        cached: episode.cached,
        local: !!episode.local,
        temporary: isPhonePlayback(episode.local),
        height:
          details.resolution === '4K'
            ? 2160
            : details.resolution === '1080P'
              ? 1080
              : details.resolution === '720P'
                ? 720
                : undefined,
        preferred: !!current.audio && details.audio === current.audio,
      },
    })
  }
  return result
}
export function defaultEpisode(source: Source) {
  return source.episodes.find((e) => !variant(source, e).kind) || source.episodes[0]
}
