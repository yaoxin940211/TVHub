import { checkUrl } from './network.ts'

export type Subscription = { kind: 'list' | 'epg' | 'vod'; title: string; address: string }
const names: Record<string, Subscription['kind']> = {
  直播: 'list',
  m3u: 'list',
  list: 'list',
  txt: 'list',
  节目单: 'epg',
  epg: 'epg',
  xmltv: 'epg',
  点播: 'vod',
  vod: 'vod',
}
// Batch input is intentionally explicit. A guide link inside an M3U file
// is a suggestion only, never an instruction to subscribe to a new host.
export function subscriptions(text: unknown, defaultKind: 'list' | 'vod' = 'list') {
  if (typeof text !== 'string' || !text.trim()) throw Error('请粘贴订阅地址')
  const result = new Map<string, Subscription>()
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const start = line.search(/https?:\/\//i)
    if (start < 0) throw Error('第 ' + (index + 1) + ' 行缺少 HTTP(S) 地址')
    const prefix = line
      .slice(0, start)
      .trim()
      .replace(/[,，|\t]+$/, '')
    const args = prefix.split(/[,，|\t]/).map((x) => x.trim())
    const kind = args.length > 1 ? names[args[0].toLowerCase()] : defaultKind
    if (args.length > 2 || !kind || typeof kind !== 'string')
      throw Error('第 ' + (index + 1) + ' 行类型或格式错误')
    let address: string
    try {
      const rawUrl = line.slice(start)
      if (/\s/.test(rawUrl)) throw Error()
      address = checkUrl(rawUrl)
    } catch {
      throw Error('第 ' + (index + 1) + ' 行地址无效或非公网地址')
    }
    const title = (args.at(-1) || new URL(address).hostname).slice(0, 80)
    result.set(kind + ' ' + address, { title, address, kind })
    if (result.size > 30) throw Error('每批最多导入 30 个来源')
  }
  if (!result.size) throw Error('未找到订阅地址')
  return [...result.values()]
}
export function guideSuggestions(body: string) {
  const header = body.trimStart().split(/\r?\n/, 1)[0]?.slice(0, 8192) || ''
  if (!/^#EXTM3U/i.test(header)) return []
  const list = new Set<string>()
  for (const match of header.matchAll(/(?:x-tvg-url|url-tvg)\s*=\s*["']([^"']+)["']/gi)) {
    for (const value of match[1].split(/[,;\s]+/)) {
      if (!value) continue
      try {
        list.add(checkUrl(value))
      } catch {}
    }
  }
  return [...list].slice(0, 8)
}
