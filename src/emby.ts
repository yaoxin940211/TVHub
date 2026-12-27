import express, { type Express, type Request, type RequestHandler } from 'express'
import { origin } from './iptv.ts'
import { knownDuration } from './media.ts'
import type { SavedPaths } from './vod-api.ts'
import type { PlaybackReport } from './phone-playback.ts'
import { isPhonePlayback } from './shared/phone.ts'
import {
  authenticate,
  identity,
  randomId,
  recent,
  revoke,
  saveProgress,
  progress,
  type Viewer,
} from './viewers.ts'
import {
  library,
  groups,
  rootId,
  lookup,
  locate,
  mediaSources,
  episodeId,
  ticks,
  userData,
} from './emby-library.ts'

function lower(obj: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(obj || {}).map(([k, v]) => [k.toLowerCase(), String(v ?? '')]))
}
function isInfuse(req: Request) {
  return ['User-Agent', 'X-Emby-Authorization', 'Authorization', 'X-Emby-Client'].some((h) =>
    /\b(?:Infuse|Firecore)\b/i.test(req.get(h) || ''),
  )
}
function token(req: Request) {
  const auth = req.get('X-Emby-Authorization') || req.get('Authorization') || ''
  return (
    req.get('X-Emby-Token') ||
    req.get('X-MediaBrowser-Token') ||
    lower(req.query).api_key ||
    auth.match(/(?:Token\s*=\s*"?|Bearer\s+)([0-9a-f]{64})/i)?.[1] ||
    ''
  )
}
export function installEmby(
  app: Express,
  serverId: string,
  serve: RequestHandler,
  savedPaths?: SavedPaths,
  playbackReport?: PlaybackReport,
) {
  const api = express.Router()
  const info = (req: Request) => ({
    Id: serverId,
    ServerName: 'TVHub',
    ProductName: 'Emby Server',
    Version: '4.8.11.0',
    LocalAddress: origin(req),
    LocalAddresses: [origin(req)],
    StartupWizardCompleted: true,
    IsStartupWizardCompleted: true,
    SupportsLibraryMonitor: false,
    SupportsHttps: false,
    OperatingSystem: process.platform,
  })
  const profile = (u: Viewer) => ({
    Name: u.name,
    Id: u.id,
    ServerId: serverId,
    HasPassword: true,
    HasConfiguredPassword: true,
    HasConfiguredEasyPassword: false,
    Policy: {
      IsAdministrator: false,
      IsDisabled: false,
      EnableAllFolders: true,
      EnableMediaPlayback: true,
      EnableVideoPlaybackTranscoding: false,
      EnableAudioPlaybackTranscoding: false,
      EnablePlaybackRemuxing: false,
    },
    Configuration: {
      EnableNextEpisodeAutoPlay: true,
      OrderedViews: [],
      GroupedFolders: [],
      MyMediaExcludes: [],
      LatestItemsExcludes: [],
    },
  })
  api.use(
    express.json({ limit: '1mb', type: ['application/json', 'application/*+json', 'text/json'] }),
    express.urlencoded({ extended: false, limit: '64kb' }),
    (req, res, next) => {
      res.set('Cache-Control', 'no-store')
      if (
        req.method !== 'GET' &&
        req.method !== 'HEAD' &&
        req.get('Origin') &&
        req.get('Origin') !== 'http://' + req.get('host')
      )
        return res.sendStatus(403)
      next()
    },
  )
  api.get('/System/Info/Public', (req, res) => res.json(info(req)))
  api.get('/Users/Public', (_req, res) => res.json([]))
  api.get('/Branding/Configuration', (_req, res) => res.json({ LoginDisclaimer: 'TVHub' }))
  api.post(['/Users/AuthenticateByName', '/Users/Authenticate'], (req, res) => {
    const b = lower(req.body)
    const auth = authenticate(req, b.username, b.pw || b.password)
    if (!auth) return res.status(401).json({ ErrorCode: 'InvalidUser', Message: '观看账号或密码错误' })
    res.json({
      AccessToken: auth.token,
      User: profile(auth.user),
      ServerId: serverId,
      SessionInfo: {
        Id: auth.token.slice(0, 32),
        UserId: auth.user.id,
        UserName: auth.user.name,
        ServerId: serverId,
        SupportsRemoteControl: false,
      },
    })
  })
  api.use((req, res, next) => {
    const key = token(req),
      user = identity(key)
    if (!user) return res.sendStatus(401)
    const pathId = req.path.match(/^\/Users\/([^/]+)/i)?.[1]
    const ids = [pathId, lower(req.query).userid, lower(req.body).userid]
    if (ids.some((v) => v && !['me', user.id].includes(v.toLowerCase()))) return res.sendStatus(403)
    res.locals.user = user
    res.locals.key = key
    next()
  })
  api.get('/System/Info', (req, res) => res.json(info(req)))
  // Infuse matches the virtual folders to the user's views during sign-in.
  // This endpoint returns a plain array, without any host filesystem paths.
  api.get('/Library/VirtualFolders', (_req, res) => {
    res.json(
      groups.map((g) => ({
        Name: g.name,
        Id: g.id,
        ItemId: g.id,
        Guid: g.id,
        CollectionType: g.movies ? 'movies' : 'tvshows',
        Locations: [],
        LibraryOptions: { PathInfos: [], EnableRealtimeMonitor: false },
        RefreshStatus: 'Idle',
      })),
    )
  })
  api.get('/Users/:user/Items/Root', (req, res) =>
    res.json(library(serverId, res.locals.user.id, origin(req)).detail(rootId)),
  )
  api.get('/Users/:user', (_req, res) => res.json(profile(res.locals.user)))
  api.get('/Users', (_req, res) => res.json([profile(res.locals.user)]))
  api.post('/Sessions/Logout', (_req, res) => {
    revoke(res.locals.key)
    res.sendStatus(204)
  })
  const sessionKey = (token: string, id: string) => 'emby/' + token.slice(0, 32) + '/' + id.slice(0, 128)
  api.post('/Sessions/Playing/Ping', (req, res) => {
    const b = { ...lower(req.query), ...lower(req.body) }
    if (b.playsessionid) playbackReport?.(req, undefined, sessionKey(res.locals.key, b.playsessionid), false)
    res.sendStatus(204)
  })
  api.post(['/Sessions/Capabilities', '/Sessions/Capabilities/Full'], (_req, res) => res.sendStatus(204))
  api.get('/Sessions', (_req, res) =>
    res.json([
      {
        Id: res.locals.key.slice(0, 32),
        UserId: res.locals.user.id,
        UserName: res.locals.user.name,
        ServerId: serverId,
      },
    ]),
  )
  api.get(['/DisplayPreferences/:id', '/System/Configuration'], (_req, res) => res.json({ CustomPrefs: {} }))
  api.get(
    [
      '/Genres',
      '/Studios',
      '/Persons',
      '/Tags',
      '/Years',
      '/Shows/NextUp',
      '/Items/:id/Similar',
      '/Items/:id/Extras',
    ],
    (_req, res) => res.json({ Items: [], TotalRecordCount: 0 }),
  )
  api.get(
    [
      '/Items/:id/RemoteImages',
      '/Items/:id/Images',
      '/Users/:user/Items/:id/SpecialFeatures',
      '/Users/:user/Items/:id/LocalTrailers',
      '/Movies/Recommendations',
      '/Shows/Upcoming',
    ],
    (_req, res) => res.json([]),
  )
  api.get(['/Items/Filters', '/Items/Filters2'], (_req, res) =>
    res.json({ Genres: [], Studios: [], Years: [], Tags: [], OfficialRatings: [] }),
  )
  api.get(['/Items/:id/Ancestors'], (_req, res) => res.json([]))
  const browse: RequestHandler = async (req, res) => {
    const q = lower(req.query),
      path = req.path.toLowerCase().replace(/\/$/, ''),
      user = res.locals.user.id
    const lib = library(serverId, user, origin(req), savedPaths, isInfuse(req))
    const start = Math.max(0, parseInt(q.startindex) || 0)
    const limit = Math.min(500, Math.max(1, parseInt(q.limit) || 100))
    const page = (items: unknown[]) =>
      res.json({
        Items: items.slice(start, start + limit),
        TotalRecordCount: items.length,
        StartIndex: start,
      })
    if (path.endsWith('/views') || path === '/library/mediafolders') return page(groups.map(lib.folder))
    if (path.endsWith('/resume') || q.filters?.toLowerCase().includes('isresumable')) {
      const list = recent(user)
        .filter((p) => p.time > 0 && !p.finished)
        .flatMap((p) => {
          const t = lookup(p.film + '00000000')
          if (
            !t ||
            (q.parentid &&
              q.parentid !== rootId &&
              !groups.some((g) => g.name === t.category && g.id === q.parentid))
          )
            return []
          if (
            q.includeitemtypes &&
            !q.includeitemtypes.toLowerCase().includes(t.category === '电影' ? 'movie' : 'episode')
          )
            return []
          const item = lib.detail(t.category === '电影' ? p.film + '00000000' : episodeId(p.film, p.episode))
          return item ? [item] : []
        })
      return page(list)
    }
    if (q.ids) return page(q.ids.split(',').slice(0, 500).map(lib.detail).filter(Boolean))
    const id = String(req.params.id || q.seriesid || q.parentid || '')
    const parent = lookup(id)
    if (parent && parent.category !== '电影')
      return page(
        lib.children(
          parent,
          path.endsWith('/episodes') ||
            id.endsWith('00000001') ||
            q.includeitemtypes?.toLowerCase() === 'episode',
        ),
      )
    if (req.params.id) return res.sendStatus(404)
    if (q.parentid === rootId && q.recursive !== 'true') return page(groups.map(lib.folder))
    const result = await lib.list(q, start, limit)
    if (path.endsWith('/latest')) return res.json(result.Items)
    if (path === '/search/hints')
      return res.json({
        SearchHints: result.Items.map((i) => ({ ...i, ItemId: i.Id, PrimaryImageTag: i.ImageTags.Primary })),
        TotalRecordCount: result.TotalRecordCount,
      })
    res.json({ ...result, StartIndex: start })
  }
  api.get(
    [
      '/Users/:user/Views',
      '/Library/MediaFolders',
      '/Items',
      '/Users/:user/Items',
      '/Users/:user/Items/Latest',
      '/Items/Latest',
      '/Users/:user/Items/Resume',
      '/Items/Resume',
      '/Shows/:id/Seasons',
      '/Shows/:id/Episodes',
      '/Search/Hints',
    ],
    browse,
  )
  api.get(
    ['/Items/:id', '/Users/:user/Items/:id', '/Users/:user/Items/:id/UserData', '/UserItems/:id/UserData'],
    (req, res) => {
      const node = library(serverId, res.locals.user.id, origin(req), savedPaths).detail(
        String(req.params.id),
      )
      if (!node) return res.sendStatus(404)
      // VidHub reads a movie's default file on the details screen. Keep
      // all alternate providers available from PlaybackInfo.
      if (
        'MediaSources' in node &&
        node.Type === 'Movie' &&
        node.MediaSources?.length &&
        ['User-Agent', 'X-Emby-Authorization', 'Authorization'].some((h) => /VidHub/i.test(req.get(h) || ''))
      ) {
        node.MediaSources = node.MediaSources.slice(0, 1)
      }
      res.json(req.path.toLowerCase().endsWith('/userdata') && 'UserData' in node ? node.UserData : node)
    },
  )
  const playback: RequestHandler = (req, res) => {
    const id = String(req.params.id),
      item = locate(id, savedPaths)
    if (!item) return res.sendStatus(404)
    const state = progress(res.locals.user.id, item.title.film, item.key)
    const options = { ...lower(req.query), ...lower(req.body) }
    const sources = mediaSources(origin(req), item.lines, state)
    const selected = options.mediasourceid
    if (selected) sources.sort((a, b) => Number(b.Id === selected) - Number(a.Id === selected))
    res.json({ MediaSources: sources, PlaySessionId: randomId() })
  }
  api.route('/Items/:id/PlaybackInfo').get(playback).post(playback)
  api.get(
    [
      '/Videos/:id/stream',
      '/Videos/:id/stream.:ext',
      '/Videos/:id/master.m3u8',
      '/Videos/:id/main.m3u8',
      '/Videos/:id/original.:ext',
    ],
    (req, res, next) => {
      const item = locate(String(req.params.id), savedPaths)
      if (!item) return res.sendStatus(404)
      const { mediasourceid: source, playsessionid } = lower(req.query)
      const line = item.lines.find((l) => l.path.split('/').pop()!.split('.')[0] === source) || item.lines[0]
      const path = line.local && !/\.(m3u8|ts)$/i.test(req.path) ? line.local : line.path
      if (isPhonePlayback(path) && playsessionid)
        res.locals.playbackSession = sessionKey(res.locals.key, playsessionid)
      res.locals.mediaKey = path.slice('/media/'.length)
      res.locals.playbackTitle = item.title.name + ' · ' + line.label
      res.locals.playbackSource = line.provider
      // Infuse's Emby reader opens /stream as one seekable file. It does not
      // follow the nested HLS playlist here. Explicit HLS requests stay HLS.
      res.locals.infuseFile = /\/stream(?:\.ts)?$/i.test(req.path) && isInfuse(req)
      next()
    },
    serve,
  )
  const report: RequestHandler = async (req, res) => {
    const b = { ...lower(req.query), ...lower(req.body) }
    const id = String(req.params.id || b.itemid || '')
    const item = locate(id, savedPaths)
    if (!item) return res.sendStatus(404)
    const film = item.title.film,
      user = res.locals.user.id
    const old = progress(user, film, item.key)
    const line =
      item.lines.find((l) => l.path.startsWith('/media/' + b.mediasourceid + '.')) ||
      item.lines.find((l) => l.route === old?.route) ||
      item.lines[0]
    const played = req.path.toLowerCase().includes('/playeditems/')
    if (!played && playbackReport) {
      const stop =
        req.method === 'DELETE' ||
        /\/Stopped\/?$/i.test(req.path) ||
        b.playedtoend === 'true' ||
        b.playbackcompleted === 'true'
      const selected = b.mediasourceid ? line : item.lines[0]
      playbackReport(
        req,
        isPhonePlayback(selected.local) ? selected.local : undefined,
        sessionKey(res.locals.key, b.playsessionid || id),
        stop,
      )
    }
    const time = played ? 0 : Number(b.positionticks) / ticks
    const duration = Number(b.runtimeticks) / ticks || knownDuration(line.path) || old?.duration || 0
    if (
      !played &&
      (!Number.isFinite(time) || time < 0 || (req.path.toLowerCase() === '/sessions/playing' && time === 0))
    )
      return res.sendStatus(204)
    const finished = played
      ? req.method !== 'DELETE'
      : b.playedtoend === 'true' || b.playbackcompleted === 'true'
    if (
      !(await saveProgress(user, {
        film,
        episode: item.key,
        label: line.label,
        route: line.route,
        time,
        duration,
        finished: Number(finished),
        at: Date.now(),
      }))
    )
      return res.sendStatus(400)
    if (played) return res.json(userData(id, progress(user, film, item.key)))
    res.sendStatus(204)
  }
  api.post(
    [
      '/Sessions/Playing',
      '/Sessions/Playing/Progress',
      '/Sessions/Playing/Stopped',
      '/Users/:user/PlayingItems/:id',
      '/Users/:user/PlayingItems/:id/Progress',
      '/Users/:user/PlayedItems/:id',
    ],
    report,
  )
  api.delete(['/Users/:user/PlayingItems/:id', '/Users/:user/PlayedItems/:id'], report)
  app.use('/emby', api)
  app.use((req, res, next) =>
    /^\/(System|Users|Items|Library|Videos|Shows|Sessions|Branding|Search|Genres|Studios|Persons|Years|Tags|DisplayPreferences|UserItems|Movies)(\/|$)/i.test(
      req.path,
    )
      ? api(req, res, next)
      : next(),
  )
}
