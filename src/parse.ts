import { SaxesParser } from 'saxes'

export { cleanChannel as normalize } from './health.ts'
import { cleanChannel as normalize } from './health.ts'

export function httpUrl(input: string, base?: string) {
  try {
    const url = new URL(input, base)
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password && url.href.length <= 4096) {
      url.hash = ''
      return url.href
    }
  } catch {}
  return ''
}

export function parseList(body: string, base?: string, fallback = '其他') {
  const entries = new Map<string, { name: string; group: string; url: string; tvg: string; logo: string }>()
  let name = '',
    group = '',
    tvg = '',
    logo = '',
    section = ''
  if (/^#EXT-X-(TARGETDURATION|STREAM-INF)/m.test(body)) throw Error('这是单路 HLS 地址，请选择手动添加频道')
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (/^#EXTINF:/i.test(line)) {
      const attr = (key: string) => line.match(new RegExp(key + '="([^"]*)"', 'i'))?.[1] || ''
      name = line.replace(/^(?:[^",]|"[^"]*")*,/, '') || attr('tvg-name')
      group = attr('group-title')
      tvg = attr('tvg-id')
      logo = attr('tvg-logo') ? httpUrl(attr('tvg-logo'), base) : ''
      continue
    }
    if (line.startsWith('#')) continue
    let link = line
    if (!name && line.includes(',')) {
      const sep = line.indexOf(',')
      link = line.slice(sep + 1).trim()
      if (link === '#genre#') {
        section = line.slice(0, sep)
        continue
      }
      name = line.slice(0, sep)
      group = section
    }
    const title = normalize(name)
    const url = httpUrl(link.split('|')[0].split('$http')[0], base)
    if (
      title &&
      url &&
      !/更新时间|^更新日期/.test(group) &&
      !/\.(?:flv|mp4|mp3|mkv|webm)(?:$|\?)/i.test(url)
    ) {
      const cat =
        /^CCTV-\d/.test(title) || group.includes('央视')
          ? '央视'
          : title.includes('卫视')
            ? '卫视'
            : /地方|频道|港·澳·台/.test(group)
              ? '地方'
              : fallback
      const previous = entries.get(url)
      entries.set(url, {
        name: title,
        group: cat,
        url,
        tvg: tvg.slice(0, 120) || previous?.tvg || '',
        logo: logo || previous?.logo || '',
      })
    }
    name = group = tvg = logo = ''
    if (entries.size >= 10000) break
  }
  if (!entries.size) throw Error('未找到有效的 HTTP(S) 频道，请检查 M3U 或 TXT 格式')
  return Array.from(entries.values())
}

export function xmlTime(s: string) {
  const match = s?.match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\s*([+-]\d{4})?/)
  if (!match) return NaN
  const [, y, m, d, h, i, sec, zone = '+0800'] = match
  return Date.parse(y + '-' + m + '-' + d + 'T' + h + ':' + i + ':' + sec + zone)
}
export function parseGuide(xml: string) {
  const parser = new SaxesParser()
  const channels = new Map<string, string>()
  const rows = [] as { id: string; name: string; start: number; end: number; title: string }[]
  let id = '',
    start = 0,
    end = 0,
    title = '',
    field = '',
    value = ''
  parser.on('opentag', ({ name, attributes: a }) => {
    if (name === 'channel') id = a.id
    if (name === 'programme') {
      id = a.channel
      start = xmlTime(a.start)
      end = xmlTime(a.stop)
      title = ''
    }
    if (name === 'title' || name === 'display-name') {
      field = name
      value = ''
    }
  })
  const append = (s: string) => {
    if (field) value += s
  }
  parser.on('text', append)
  parser.on('cdata', append)
  parser.on('closetag', ({ name }) => {
    if (name === field) {
      if (field === 'display-name' && !channels.has(id)) channels.set(id, normalize(value))
      else if (field === 'title' && !title) title = value.trim().slice(0, 180)
      field = ''
    }
    if (name === 'programme' && title && end > start)
      rows.push({ id, name: channels.get(id) || normalize(id), start, end, title })
  })
  parser.write(xml).close()
  if (!rows.length) throw Error('没有可用的 XMLTV 节目')
  return rows
}
