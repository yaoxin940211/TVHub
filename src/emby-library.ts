import { readCatalog } from './catalog.ts'
import { db } from './library.ts'
import { pick, type SavedPaths } from './vod-api.ts'
import { digest, progress, type Progress } from './viewers.ts'
import type { Route } from './vod.ts'
import { knownDuration } from './media.ts'
import { episodeVersion } from './download-catalog.ts'
import { compatible, versionOf, type Version } from './quality.ts'
import { localPriority } from './shared/phone.ts'

export const ticks = 10000000
export const groups = ['电影', '电视剧', '动漫', '综艺', '纪录片', '短剧'].map((name, i) => ({
  name,
  id: 'f'.repeat(30) + '0' + (i + 1),
  movies: i === 0,
}))
export const rootId = 'f'.repeat(32)
const movieId = (film: string) => film + '00000000'
const seasonId = (film: string) => film + '00000001'
export const episodeId = (film: string, key: string) => film + digest(key).slice(0, 8)
export type Title = {
  film: string
  name: string
  category: string
  year: string
  genre: string
  updated: string
}
type Track = {
  route: string
  path: string
  local?: string
  version?: Version
  label: string
  key: string
  provider: string
}
export function lookup(id: string) {
  if (!/^[a-f0-9]{32}$/.test(id)) return
  return db.prepare('SELECT * FROM vod_titles WHERE film=?').get(id.slice(0, 24)) as Title | undefined
}
export function tracks(film: string, savedPaths?: SavedPaths) {
  const saved = savedPaths?.(film)
  const parts = new Map<string, Track[]>()
  const rows = pick(film)
  for (const row of rows) {
    const routes: Route[] = JSON.parse(String(row.routes))
    for (const [i, r] of routes.entries()) {
      const route = row.id + '-' + i
      for (const [j, e] of r.episodes.entries()) {
        const ext = /\.mp4(?:\?|$)/i.test(e.url) ? 'mp4' : 'm3u8'
        const path = '/media/v' + route + '-' + j + '.' + ext
        const key = row.category === '电影' ? 'main' : e.key
        const track = {
          route,
          path,
          local: saved?.get(path),
          key: e.key,
          version: saved?.size
            ? episodeVersion(r.version || versionOf(String(row.name), String(row.remark), r.code), e.label)
            : undefined,
          label: e.label,
          provider:
            row.provider +
            (routes.length > 1 ? ' · ' + r.code : '') +
            (row.category === '电影' && r.episodes.length > 1 ? ' · ' + e.label : ''),
        }
        if (!parts.has(key)) parts.set(key, [])
        parts.get(key)!.push(track)
      }
    }
  }
  // Movie tracks can also include trailers, alternate cuts and separate parts.
  if (saved?.size) {
    for (const lines of parts.values()) {
      const first = lines[0]
      const preferred = (line: Track) =>
        line.key === first.key && compatible(first.version, line.version) ? localPriority(line.local) : 0
      lines.sort((a, b) => preferred(b) - preferred(a))
    }
  }
  const keys = [...parts.keys()]
  if (keys.every((k) => /^n\d+$/.test(k))) keys.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
  return { rows, keys, parts }
}
export function locate(id: string, savedPaths?: SavedPaths) {
  const title = lookup(id)
  if (!title) return
  const tree = tracks(title.film, savedPaths)
  const index =
    title.category === '电影' && id === movieId(title.film)
      ? 0
      : tree.keys.findIndex((k) => episodeId(title.film, k) === id)
  if (index < 0) return
  const key = tree.keys[index]
  const lines = tree.parts.get(key)
  if (!lines?.length) return
  return { title, tree, key, index, lines }
}
export function userData(id: string, p?: Progress) {
  return {
    Key: id,
    ItemId: id,
    IsFavorite: false,
    Played: !!p?.finished,
    PlayCount: p?.finished ? 1 : 0,
    PlaybackPositionTicks: Math.round((p?.time || 0) * ticks),
    PlayedPercentage: p?.finished ? 100 : p?.duration ? (100 * p.time) / p.duration : 0,
    LastPlayedDate: p ? new Date(p.at).toISOString() : undefined,
  }
}
export function mediaSources(base: string, lines: Track[], p?: Progress) {
  return lines.map((l) => {
    const path = l.local || l.path
    const container = path.endsWith('.mp4') ? 'mp4' : 'm3u8'
    return {
      Id: l.path.split('/').pop()!.split('.')[0],
      Name: l.provider,
      Protocol: 'Http',
      Type: 'Default',
      Path: base + path,
      Container: container,
      DirectStreamUrl: path,
      SupportsDirectPlay: true,
      SupportsDirectStream: true,
      SupportsTranscoding: false,
      IsRemote: false,
      IsInfiniteStream: false,
      RequiresOpening: false,
      RequiresClosing: false,
      RunTimeTicks: Math.round((knownDuration(l.path) || p?.duration || 0) * ticks) || undefined,
      MediaStreams: [],
      Formats: [container],
    }
  })
}
export function library(
  server: string,
  user: string,
  base: string,
  savedPaths?: SavedPaths,
  includeMovieSource = false,
) {
  const common = {
    ServerId: server,
    LocationType: 'FileSystem',
    IsVirtualItem: false,
    ProviderIds: {},
    BackdropImageTags: [],
    ImageTags: {},
    IsFolder: true,
  }
  const folder = (g: (typeof groups)[number]) => ({
    ...common,
    Name: g.name,
    Id: g.id,
    ParentId: rootId,
    Type: 'CollectionFolder',
    CollectionType: g.movies ? 'movies' : 'tvshows',
    UserData: userData(g.id),
    ChildCount: db.prepare('SELECT count(*) n FROM vod_titles WHERE category=?').get(g.name)?.n,
  })
  function card(t: Title, tree?: ReturnType<typeof tracks>, index?: number, season = false) {
    const film = t.film
    const movie = t.category === '电影'
    const episode = index !== undefined
    const key = episode ? tree!.keys[index] : movie ? 'main' : ''
    const playable = movie || episode
    const id = season ? seasonId(film) : episode ? episodeId(film, key) : movieId(film)
    const p = playable ? progress(user, film, key) : undefined
    // Infuse 在打开电影文件夹时就读取首选文件。详情和播放信息仍保留全部线路。
    const lines = tree
      ? tree.parts.get(key)
      : movie && includeMovieSource
        ? tracks(film, savedPaths).parts.get(key)?.slice(0, 1)
        : undefined
    const sources = lines ? mediaSources(base, lines, p) : undefined
    const row = tree?.rows[0]
    const date = Date.parse(t.updated.replace(' ', 'T') + '+08:00')
    const group = groups.find((g) => g.name === t.category)!
    const genres = [
      ...new Set(
        (t.genre || '')
          .split(/[,，、/]/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ]
    const people = new Map<string, { Id: string; Name: string; Type: string; Role: string }>()
    if (row) {
      for (const [type, names] of [
        ['Director', tree?.rows.find((r) => r.director)?.director],
        ['Actor', tree?.rows.find((r) => r.actors)?.actors],
      ] as const) {
        for (const name of String(names || '')
          .split(/[,，、]/)
          .map((s) => s.trim())
          .filter(Boolean)) {
          if (!people.has(name))
            people.set(name, { Id: digest('person:' + name).slice(0, 32), Name: name, Type: type, Role: '' })
        }
      }
    }
    return {
      ...common,
      Id: id,
      Name: season ? '第 1 季' : episode ? lines![0].label : t.name,
      SortName: t.name,
      Type: season ? 'Season' : episode ? 'Episode' : movie ? 'Movie' : 'Series',
      MediaType: playable ? 'Video' : undefined,
      IsFolder: !playable,
      IsSeries: !movie,
      ParentId: episode ? seasonId(film) : season ? movieId(film) : group.id,
      SeriesId: episode || season ? movieId(film) : undefined,
      SeriesName: episode || season ? t.name : undefined,
      SeasonId: episode ? seasonId(film) : undefined,
      SeasonName: episode ? '第 1 季' : undefined,
      IndexNumber: episode ? index + 1 : season ? 1 : undefined,
      ParentIndexNumber: episode ? 1 : undefined,
      ChildCount: !playable ? (season ? tree?.keys.length : 1) : undefined,
      RecursiveItemCount: !playable ? tree?.keys.length : undefined,
      ProductionYear: Number(t.year) || undefined,
      DateCreated: Number.isFinite(date) ? new Date(date).toISOString() : undefined,
      Genres: genres,
      GenreItems: genres.map((Name) => ({ Name, Id: digest('genre:' + Name).slice(0, 32) })),
      Studios: [],
      Tags: [],
      Taglines: [],
      Overview: String(row?.synopsis || ''),
      People: [...people.values()],
      ImageTags: { Primary: film },
      SeriesPrimaryImageTag: episode || season ? film : undefined,
      PrimaryImageAspectRatio: 0.7,
      UserData: userData(id, p),
      RunTimeTicks: sources?.[0]?.RunTimeTicks || (p?.duration ? Math.round(p.duration * ticks) : undefined),
      Path: sources?.[0]?.Path,
      Container: sources?.[0]?.Container,
      MediaSources: sources,
      MediaStreams: sources?.[0]?.MediaStreams,
      VideoType: playable ? 'VideoFile' : undefined,
      PlayAccess: 'Full',
    }
  }
  function detail(id: string) {
    if (id === rootId) return { ...common, Name: 'TVHub', Id: id, Type: 'Folder', ChildCount: groups.length }
    const group = groups.find((g) => g.id === id)
    if (group) return folder(group)
    const t = lookup(id)
    if (!t) return
    const tree = tracks(t.film, savedPaths)
    if (id === movieId(t.film)) return card(t, tree)
    if (t.category === '电影') return
    if (id === seasonId(t.film)) return card(t, tree, undefined, true)
    const i = tree.keys.findIndex((k) => episodeId(t.film, k) === id)
    if (i >= 0) return card(t, tree, i)
  }
  function children(t: Title, episodes: boolean) {
    const tree = tracks(t.film, savedPaths)
    return episodes ? tree.keys.map((_, i) => card(t, tree, i)) : [card(t, tree, undefined, true)]
  }
  async function list(q: Record<string, string>, start: number, limit: number) {
    const group = groups.find((g) => g.id === q.parentid)
    const where: string[] = [],
      args: string[] = []
    const types = q.includeitemtypes?.toLowerCase().split(',') || []
    const search = (q.searchterm || '').trim().slice(0, 80)
    if (group) {
      where.push('category=?')
      args.push(group.name)
    } else if (q.parentid && q.parentid !== rootId) return { Items: [], TotalRecordCount: 0 }
    if (types.includes('movie') && !types.includes('series')) where.push("category='电影'")
    if (types.includes('series') && !types.includes('movie')) where.push("category<>'电影'")
    if (q.years) {
      where.push('year=?')
      args.push(q.years.split(',')[0])
    }
    if (q.genres) {
      where.push('instr(genre,?)')
      args.push(q.genres.split('|')[0])
    }
    if (q.isplayed || q.filters?.toLowerCase().includes('played')) {
      const played = q.isplayed === 'true' || q.filters?.toLowerCase() === 'isplayed'
      where.push(
        (played ? '' : 'NOT ') +
          'EXISTS(SELECT 1 FROM viewer_progress p WHERE p.film=vod_titles.film AND viewer=? AND finished=1)',
      )
      args.push(user)
    }
    const sort = q.sortby?.toLowerCase().split(',')[0]
    const order =
      sort === 'sortname' || sort === 'name'
        ? 'name'
        : sort === 'productionyear' || sort === 'premieredate'
          ? 'year'
          : 'updated'
    const dir = q.sortorder?.toLowerCase().startsWith('asc') ? ' ASC' : ' DESC'
    const page = await readCatalog(db, 'titles', {
      where,
      args,
      search,
      order: order + dir,
      offset: start,
      limit,
    })
    return { Items: page.items.map((t) => card(t)), TotalRecordCount: page.total }
  }
  return { detail, children, folder, list }
}
