import { rank, type Health } from './quality.ts'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { Express, Request } from 'express'
import { catalog, guide, resolveStream } from './library.ts'

export const origin = (req: Request) => 'http://' + req.get('host')
const attr = (s: string) => s.replace(/[\x00-\x1f"]/g, ' ').trim()
const xml = (s: string) =>
  s
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
const date = (t: number) => new Date(t).toISOString().slice(0, 19).replace(/\D/g, '') + ' +0000'
type Channel = { id: string; name: string; group: string; logo: string; lines: number[]; ok: boolean }
function channels() {
  const map = new Map<string, Channel>()
  const rows = catalog() as unknown as Array<{
    id: number
    name: string
    category: string
    height: number
    codec: string
    elapsed: number
    error: string
    logo?: string
    health?: Health
  }>
  const score = (x: (typeof rows)[number]) => (x.height && !x.error ? 200 : 0) + rank(x, 'balanced', false)
  for (const row of rows.sort((a, b) => score(b) - score(a))) {
    const { name, category } = row
    if (!map.has(name)) {
      const icon = name.replace(/^CCTV-/, 'CCTV') + '.png'
      const logo =
        !/[\\/:]/.test(icon) && existsSync('dist/assets/' + icon) ? '/assets/' + encodeURIComponent(icon) : ''
      const id = createHash('sha256').update(name).digest('hex').slice(0, 20)
      map.set(name, {
        id,
        name,
        group: category,
        logo: logo || row.logo || '',
        lines: [],
        ok: !!row.height && !row.error,
      })
    }
    if (row.logo && !map.get(name)!.logo) map.get(name)!.logo = row.logo
    map.get(name)!.lines.push(row.id)
  }
  const order = ['央视', '卫视', '地方']
  const groupRank = (s: string) => (order.includes(s) ? order.indexOf(s) : 3)
  const collator = new Intl.Collator('zh-CN', { numeric: true })
  return [...map.values()].sort(
    (a, b) =>
      groupRank(a.group) - groupRank(b.group) ||
      collator.compare(a.group, b.group) ||
      collator.compare(a.name, b.name),
  )
}
let routing: { expires: number; list: Map<string, Channel> } | undefined
export function liveName(id: string) {
  return routing?.list.get(id)?.name
}
export function liveUrls(id: string) {
  if (!routing || routing.expires <= Date.now()) {
    routing = { expires: Date.now() + 4000, list: new Map(channels().map((c) => [c.id, c])) }
  }
  const channel = routing.list.get(id)
  return (channel?.lines || [])
    .slice(0, 5)
    .map(resolveStream)
    .filter((x): x is string => !!x)
}
export function installIptv(app: Express) {
  app.get('/live.m3u', (req, res) => {
    const base = origin(req)
    const lines = ['#EXTM3U x-tvg-url="' + base + '/epg.xml" url-tvg="' + base + '/epg.xml"']
    for (const c of channels()) {
      if (!c.ok && req.query.all !== '1') continue
      const name = attr(c.name)
      lines.push(
        '#EXTINF:-1 tvg-id="' +
          c.id +
          '" tvg-name="' +
          name +
          '" tvg-logo="' +
          (c.logo ? base + c.logo : '') +
          '" group-title="' +
          attr(c.group) +
          '",' +
          name,
        base + '/live/' + c.id + '.m3u8',
      )
    }
    res
      .set('Cache-Control', 'no-cache')
      .type('audio/x-mpegurl; charset=utf-8')
      .send(lines.join('\r\n') + '\r\n')
  })
  app.get('/epg.xml', (_req, res) => {
    const list = channels()
    const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<tv generator-info-name="TVHub">']
    for (const c of list)
      out.push('<channel id="' + c.id + '"><display-name>' + xml(c.name) + '</display-name></channel>')
    for (const c of list) {
      for (const p of guide(c.name)) {
        out.push(
          '<programme start="' +
            date(Number(p.start)) +
            '" stop="' +
            date(Number(p.end)) +
            '" channel="' +
            c.id +
            '"><title>' +
            xml(String(p.title)) +
            '</title></programme>',
        )
      }
    }
    res.type('application/xml; charset=utf-8').send([...out, '</tv>'].join('\n'))
  })
}
