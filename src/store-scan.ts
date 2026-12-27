import { gunzipSync } from 'node:zlib'
import { parse, type ParseError } from 'jsonc-parser'
import { checkUrl, openRemote, readBytes } from './network.ts'
import { parseList } from './parse.ts'
import { getPage, parseVod } from './vod.ts'

type Candidate = { kind: 'list' | 'vod'; address: string; title: string }
const mb = 1024 * 1024
function addressOf(value: unknown, base?: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) return ''
  try {
    return checkUrl(value.trim(), base)
  } catch {
    return ''
  }
}
export function sourceKey(kind: string, address: string) {
  const url = addressOf(address)
  if (!url || kind !== 'vod') return kind + ' ' + (url || address)
  // getPage overwrites these parameters for every request.
  const target = new URL(url)
  for (const name of ['ac', 'at', 'pg', 'pagesize']) target.searchParams.delete(name)
  target.pathname = target.pathname.replace(/\/+$/, '')
  return 'vod ' + target.href
}

function items(value: unknown) {
  return Array.isArray(value) ? value.slice(0, 500) : []
}

// Some older TVBox configs wrap a playlist URL in a local proxy instruction.
// Extract only the static address. Never invoke the proxy or any plugin.
function playlist(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('proxy://')) return value
  const ext = new URLSearchParams(value.slice(value.indexOf('?') + 1)).get('ext')?.replaceAll(' ', '+') || ''
  if (ext.length > 6000) return ''
  const decoded = /^https?:\/\//i.test(ext) ? ext : Buffer.from(ext, 'base64').toString()
  return /^https?:\/\//i.test(decoded) ? decoded : ''
}

async function validate(entry: Candidate, signal: AbortSignal) {
  if (entry.kind === 'vod') {
    const page = await getPage(entry.address, 1, '', 100, signal, 4 * mb)
    return page.items.some(
      (item) =>
        item &&
        parseVod(item, entry.address)?.routes.some((route) =>
          route.episodes.some((episode) => addressOf(episode.url)),
        ),
    )
  }
  const response = await openRemote(entry.address, signal)
  const bytes = await readBytes(response, 8 * mb)
  const text = (
    bytes[0] === 31 && bytes[1] === 139 ? gunzipSync(bytes, { maxOutputLength: 8 * mb }) : bytes
  ).toString()
  // A JSON error or HTML response with commas may otherwise look like relative TXT channels.
  const body = text.trimStart()
  if (['<', '{', '['].includes(body[0]) || !/^#EXTINF:|^[^#\r\n,]+,[ \t]*https?:\/\//im.test(body))
    return false
  return parseList(text, response.url || entry.address).some((row) => addressOf(row.url))
}

async function parallel<T>(
  entries: T[],
  signal: AbortSignal,
  visit: (item: T, signal: AbortSignal) => Promise<void>,
) {
  let index = 0
  async function worker() {
    while (index < entries.length && !signal.aborted) {
      await visit(entries[index++], AbortSignal.any([signal, AbortSignal.timeout(10000)]))
    }
  }
  await Promise.all([worker(), worker(), worker()])
}

export async function scanStore(root: string, known: Set<string>, cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(120000)])
  const visited = new Set([root])
  const candidates = new Map<string, Candidate>()
  let failed = 0,
    skipped = 0,
    limited = false
  let level = [root]
  for (let depth = 0; level.length && !signal.aborted; depth++) {
    const next: string[] = []
    await parallel(level, signal, async (url, timeout) => {
      try {
        const response = await openRemote(url, timeout)
        const body = (await readBytes(response, 2 * mb)).toString().replace(/^\uFEFF/, '')
        const errors: ParseError[] = []
        const config = parse(body, errors, { allowTrailingComma: true })
        if (
          errors.length ||
          !config ||
          ![config.urls, config.storeHouse, config.sites, config.lives].some(Array.isArray)
        )
          throw Error('未识别 TVBox 仓库配置')
        const base = response.url || url
        for (const child of [...items(config.storeHouse), ...items(config.urls)]) {
          const address = addressOf(
            typeof child === 'string' ? child : (child?.sourceUrl ?? child?.url),
            base,
          )
          if (!address) {
            skipped++
            continue
          }
          if (visited.has(address)) continue
          if (depth >= 3 || visited.size >= 40) {
            limited = true
            continue
          }
          visited.add(address)
          next.push(address)
        }
        function add(kind: Candidate['kind'], value: unknown, name: unknown) {
          const address = addressOf(value, base)
          if (!address) {
            skipped++
            return
          }
          const key = sourceKey(kind, address)
          if (candidates.has(key)) return
          if (candidates.size >= 300) {
            limited = true
            return
          }
          const title = (typeof name === 'string' && name.trim()) || new URL(address).hostname
          candidates.set(key, { kind, address, title: title.slice(0, 80) })
        }
        for (const site of items(config.sites)) {
          if (
            typeof site?.api !== 'string' ||
            (site.type != null && ![0, 1, '0', '1'].includes(site.type)) ||
            /^(?:csp_|js_|py_)|\.(?:js|jar|py)(?:[?#]|$)/i.test(site.api.trim())
          ) {
            skipped++
            continue
          }
          add('vod', site.api, site.name)
        }
        for (const live of items(config.lives)) {
          if (Array.isArray(live?.channels) && !live.url) {
            for (const channel of items(live.channels)) {
              for (const value of items(channel?.urls)) {
                if (typeof value === 'string' && value.startsWith('proxy://'))
                  add('list', playlist(value), channel.name)
              }
            }
          } else add('list', playlist(typeof live === 'string' ? live : live?.url), live?.name)
        }
      } catch (error) {
        if (url === root) throw error
        failed++
      }
    })
    level = next
  }
  const entries: Candidate[] = []
  const vod: Candidate[] = [],
    live: Candidate[] = []
  for (const [key, entry] of candidates) {
    if (known.has(key)) entries.push(entry)
    else if (entry.kind === 'vod') vod.push(entry)
    else live.push(entry)
  }
  // A long list of unavailable sites must not exhaust the budget before the first playlist.
  const probes: Candidate[] = []
  for (let i = 0; i < Math.max(live.length, vod.length); i++) {
    if (live[i]) probes.push(live[i])
    if (vod[i]) probes.push(vod[i])
  }
  if (probes.length > 100) limited = true
  await parallel(probes.slice(0, 100), signal, async (entry, timeout) => {
    try {
      if (await validate(entry, timeout)) {
        entries.push(entry)
        return
      }
    } catch {
      /* 失效来源不影响同仓其他站点 */
    }
    failed++
  })
  cancel.throwIfAborted()
  return { entries, failed, skipped, limited: limited || signal.aborted }
}
