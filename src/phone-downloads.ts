import express, { type Express, type Request, type Response } from 'express'
import { PhonePlayback, type PlaybackReport } from './phone-playback.ts'
import type { installDownloads } from './downloads.ts'
import { compatible } from './quality.ts'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, statfsSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { phoneAttachment, streamPhoneMp4 } from './phone-stream.ts'
import { downloadOptions, type MediaItem } from './download-catalog.ts'
import { reservedSpace, safeName } from './download-files.ts'
import { downloadMedia, type FetchMedia } from './download-media.ts'
import { remotePool } from './network.ts'
import { withMedia } from './egress.ts'
import { isPhonePlayback, phoneLimit, type PhoneDownload, type PhoneEntry } from './shared/phone.ts'
import {
  folderPattern,
  marker,
  phoneRetentionHours,
  storeReady,
  forgetReady,
  restoreReady,
  validPhoneFile,
} from './phone-retention.ts'
import type { VideoCache } from './video-cache.ts'

function phoneMedia<T>(item: MediaItem, fn: () => T) {
  return withMedia(
    { kind: '手机下载', name: item.name + ' · ' + item.label, line: '#' + item.source + ' · ' + item.code },
    fn,
  )
}
type Preparation = {
  playback: PhonePlayback
  key: string
  dir: string
  output: string
  abort: AbortController
  result: Promise<void>
  progress: Pick<PhoneDownload, 'state' | 'done' | 'total' | 'bytes' | 'error'>
  users: number
}
type Ticket = {
  owner: string
  device?: string
  record?: number
  error?: string
  expires: number
  item: MediaItem
  name: string
  mode: PhoneDownload['mode']
  task?: Preparation
  readers: number
}
type Options = {
  cache?: VideoCache
  get?: FetchMedia
  prepare?: typeof downloadMedia
  directory?: string
  now?: () => number
  hasSpace?: (directory: string) => boolean
}
const directPool = remotePool(4)
const hour = 3600000
function availableSpace(dir: string) {
  const disk = statfsSync(dir)
  return disk.bavail * disk.bsize > reservedSpace
}
function filename(item: MediaItem) {
  return (safeName(item.name, 55) + ' - ' + safeName(item.label, 25) + '.mp4').replace(
    /[\uD800-\uDFFF]/gu,
    '_',
  )
}

function message(error: unknown) {
  const text = error instanceof Error ? error.message : ''
  if (/加密|受保护/.test(text)) return '此视频已加密或受保护，不能保存'
  if (/仅支持已结束/.test(text)) return '只能下载已经结束的点播视频'
  if (/磁盘空间|ENOSPC/.test(text)) return '服务器空间不足'
  if (/FFmpeg|FFprobe/.test(text)) return '服务器缺少可用的 FFmpeg 或 FFprobe'
  if (/独立音轨|分片格式|初始化分片/.test(text)) return '此分片格式暂不支持，请更换线路'
  return '视频准备失败，请重试或更换线路'
}

// The browser receives a short-lived ticket, never an upstream URL, disk path or queue ID.
export function installPhoneDownloads(
  app: Express,
  db: DatabaseSync,
  saved: (item: MediaItem) => string | undefined,
  {
    cache,
    get,
    prepare = downloadMedia,
    directory = 'data/phone-temp',
    now = Date.now,
    hasSpace = availableSpace,
  }: Options = {},
) {
  const api = express.Router()
  const tickets = new Map<string, Ticket>()
  const tasks = new Map<string, Preparation>()
  let running = 0
  let waitingForSpace = false
  let closed = false
  const root = resolve(directory)
  const discard = (dir: string) =>
    rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() =>
      console.warn('手机临时文件将于下次启动清理'),
    )
  function retain(ticket: Ticket, hours = phoneRetentionHours(db)) {
    if (ticket.record) return
    ticket.expires = now() + hours * hour
    if (!ticket.device) return
    try {
      ticket.record = storeReady(db, {
        owner: ticket.owner,
        device: ticket.device,
        item: ticket.item,
        mode: ticket.mode,
        expires: ticket.expires,
        dir: ticket.task?.dir,
        bytes: ticket.task?.progress.bytes ?? 0,
      })
    } catch {
      console.warn('未能记录已就绪的手机下载，重启后需要重新添加')
    }
  }
  function preparation(key: string, dir: string, bytes?: number): Preparation {
    return {
      playback: new PhonePlayback(now),
      key,
      dir,
      output: join(dir, 'video.mp4'),
      abort: new AbortController(),
      users: 0,
      progress: { state: bytes === undefined ? 'preparing' : 'ready', done: 0, total: 0, bytes: bytes ?? 0 },
      result: Promise.resolve(),
    }
  }
  try {
    const keep = new Set<string>()
    for (const job of restoreReady(db, root, now(), saved)) {
      const { id, item, mode, expires, owner, device, dir, bytes } = job
      let task: Preparation | undefined
      if (dir) {
        const key = item.fingerprint
        task = tasks.get(key) ?? preparation(key, dir, bytes)
        tasks.set(key, task)
        task.users++
        keep.add(dir)
      }
      tickets.set(randomUUID(), {
        record: id,
        item,
        mode,
        expires,
        owner,
        device,
        task,
        name: filename(item),
        readers: 0,
      })
    }
    // 只回收带标记且不再被已就绪任务使用的目录。
    if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      for (const dir of readdirSync(root, { withFileTypes: true })) {
        if (!dir.isDirectory() || !folderPattern.test(dir.name)) continue
        const path = join(root, dir.name)
        if (!keep.has(path) && lstatSync(join(path, marker), { throwIfNoEntry: false })?.isFile())
          void discard(path)
      }
    }
  } catch {
    console.warn('未能检查上次的手机临时文件')
  }
  function merge(item: MediaItem) {
    const key = item.fingerprint

    mkdirSync(root, { recursive: true })
    if (!lstatSync(root).isDirectory()) throw Error('临时文件夹无效')
    if (!hasSpace(root)) return
    const dir = mkdtempSync(join(root, 'merge-'))
    try {
      writeFileSync(join(dir, marker), '', { flag: 'wx' })
    } catch (error) {
      void discard(dir)
      throw error
    }
    const id = 'phone-' + randomUUID()
    const task = preparation(key, dir)
    tasks.set(key, task)
    running++
    const signal = AbortSignal.any([task.abort.signal, AbortSignal.timeout(2 * 60 * 60_000)])
    task.result = Promise.resolve()
      .then(() =>
        phoneMedia(item, () =>
          prepare(
            item.url,
            join(dir, 'parts'),
            task.output,
            signal,
            ({ done, total, bytes, merging }) => {
              task.progress = { done, total, bytes, state: merging ? 'merging' : 'preparing' }
            },
            get,
            { id, cache, verify: true },
          ),
        ),
      )
      .then((bytes) => {
        task.progress = { ...task.progress, state: 'ready', bytes }
      })
      .catch((error) => {
        task.progress = { ...task.progress, state: 'failed', error: message(error) }
        if (tasks.get(key) === task) tasks.delete(key)
        return discard(dir)
      })
      .finally(() => {
        cache?.unpublish(id)
        running--
        if (!closed) {
          const hours = phoneRetentionHours(db)
          for (const ticket of tickets.values()) {
            if (ticket.task !== task) continue
            if (task.progress.state === 'ready') retain(ticket, hours)
            else ticket.expires = now() + hours * hour
          }
          sweep()
        }
      })
    return task
  }

  function release(token: string, ticket: Ticket) {
    tickets.delete(token)
    if (ticket.record) {
      try {
        forgetReady(db, ticket.record)
      } catch {
        console.warn('未能清除手机下载记录，将在重启后重新检查')
      }
    }
    const task = ticket.task
    if (!task || --task.users > 0) return
    if (tasks.get(task.key) === task) tasks.delete(task.key)
    task.abort.abort()
    void task.result.then(() => discard(task.dir))
  }
  function queued(ticket: Ticket) {
    return (ticket.mode === 'merge' || ticket.mode === 'mp4') && !ticket.task && !ticket.error
  }
  function expired(ticket: Ticket) {
    return !ticket.readers && ticket.expires <= now() && !preparing(ticket) && !queued(ticket)
  }
  function playing(ticket: Ticket) {
    return ticket.task?.playback.busy()
  }
  // Map 保持加入顺序。等待中的任务不创建目录，也不占用准备名额。
  function sweep() {
    for (const [token, ticket] of tickets) if (expired(ticket) && !playing(ticket)) release(token, ticket)
    waitingForSpace = false
    for (const ticket of tickets.values()) {
      if (!queued(ticket)) continue
      const { item } = ticket
      const shared = tasks.get(item.fingerprint)
      if (!shared && (running >= 2 || waitingForSpace)) continue
      try {
        if (downloadOptions(db, item.film).get(item.path)?.fingerprint !== item.fingerprint) {
          ticket.error = '该线路已失效，请刷新片目'
          continue
        }
        if (saved(item)) {
          ticket.mode = 'saved'
        } else {
          ticket.task = shared ?? merge(item)
          if (!ticket.task) {
            waitingForSpace = true
            continue
          }
          ticket.task.users++
        }
        if (!preparing(ticket)) retain(ticket)
      } catch {
        ticket.error = '无法准备临时文件，请重试'
      }
    }
  }
  const timer = setInterval(sweep, 30_000).unref()
  const lookup = (req: Request, file = false) => {
    sweep()
    const ticket = tickets.get(String(req.params.token))
    if (!ticket || expired(ticket) || ticket.owner !== req.socket.remoteAddress) return
    if (!file && ticket.device && ticket.device !== browser(req)) return
    return ticket
  }
  function preparing(ticket: Ticket) {
    return ticket.task && ['preparing', 'merging'].includes(ticket.task.progress.state)
  }
  function status(token: string, ticket: Ticket): PhoneDownload {
    return {
      token,
      name: ticket.name,
      mode: ticket.mode,
      state: ticket.error ? 'failed' : queued(ticket) ? 'queued' : 'ready',
      error: ticket.error,
      done: 0,
      total: 0,
      bytes: 0,
      ...ticket.task?.progress,
    }
  }
  function entry(token: string, ticket: Ticket, hours: number): PhoneEntry {
    const { item } = ticket
    const info = status(token, ticket)
    return {
      ...info,
      film: item.film,
      part: item.path.slice('/media/'.length),
      title: item.name + ' · ' + item.label,
      line: item.code,
      waitingForSpace: (queued(ticket) && waitingForSpace) || undefined,
      transferring: ticket.readers > 0 || undefined,
      retentionHours: queued(ticket) || preparing(ticket) ? hours : undefined,
      minutesLeft:
        info.state === 'ready' && !ticket.readers ? Math.ceil((ticket.expires - now()) / 60000) : undefined,
    }
  }
  function browser(req: Request) {
    const id = req.get('X-TVHub-Phone')
    return id && /^[a-f0-9]{32}$/.test(id) ? createHash('sha256').update(id).digest('hex') : undefined
  }
  app.use('/api/phone-downloads', api)
  api.use(
    (req, res, next) => {
      if (
        req.method === 'POST' &&
        (req.get('X-TVHub') !== '1' ||
          (req.get('Origin') && req.get('Origin') !== 'http://' + req.get('host')))
      )
        return res.sendStatus(403)
      next()
    },
    express.json({ limit: '2kb' }),
  )
  api.get('/center', (req, res) => {
    const device = browser(req)
    if (!device) return res.sendStatus(403)
    sweep()
    const own: PhoneEntry[] = []
    const hours = phoneRetentionHours(db)
    for (const [token, ticket] of tickets) {
      if (expired(ticket) || ticket.owner !== req.socket.remoteAddress || device !== ticket.device) continue
      own.push(entry(token, ticket, hours))
    }
    res.json(own)
  })
  api.post(['/', '/batch'], (req, res) => {
    const batch = req.path === '/batch'
    const device = browser(req)
    if ((batch || req.get('X-TVHub-Phone') !== undefined) && !device) return res.sendStatus(403)
    const { film, path, paths } = req.body || {}
    const requested = batch ? paths : [path]
    if (
      Object.keys(req.body || {}).some((key) => key !== 'film' && key !== (batch ? 'paths' : 'path')) ||
      typeof film !== 'string' ||
      !/^[a-f0-9]{24}$/.test(film) ||
      !Array.isArray(requested) ||
      !requested.length ||
      requested.length > phoneLimit ||
      requested.some((p) => typeof p !== 'string' || !/^\/media\/v\d+-\d+-\d+\.(mp4|m3u8)$/.test(p))
    )
      return res.status(400).json({ error: '请选择片库中的视频和分集' })
    sweep()
    const owner = req.socket.remoteAddress!
    const own = [...tickets].filter(([, ticket]) => ticket.owner === owner && !expired(ticket))
    const options = downloadOptions(db, film)
    const hours = phoneRetentionHours(db)
    const selected = new Map<string, Ticket>()
    const replaced = new Map<string, Ticket>()
    for (const path of new Set<string>(requested)) {
      const item = options.get(path)
      if (!item) return res.status(404).json({ error: '该线路已失效，请刷新片目' })
      const old =
        device && own.find(([, t]) => t.device === device && t.item.film === film && t.item.path === path)
      if (old) {
        const [token, ticket] = old
        if (ticket.item.fingerprint === item.fingerprint && status(token, ticket).state !== 'failed') {
          selected.set(token, ticket)
          continue
        }
        if (ticket.readers) return res.status(409).json({ error: '文件正在传输，请稍后再试' })
        if (playing(ticket)) return res.status(409).json({ error: '视频正在播放，请稍后再试' })
        replaced.set(token, ticket)
      }
      // 下载中心先在电脑备好整集。旧版无浏览器标识的 MP4 请求仍按需转发。
      const mode = saved(item) ? 'saved' : path.endsWith('.mp4') ? (device ? 'mp4' : 'direct') : 'merge'
      const name = filename(item)
      selected.set(randomUUID(), {
        owner,
        device,
        expires: now() + hours * hour,
        item,
        name,
        mode,
        readers: 0,
      })
    }
    const added = [...selected.keys()].filter((token) => !tickets.has(token)).length - replaced.size
    if (tickets.size + added > 128) return res.status(429).json({ error: '服务器任务已满，请稍后重试' })
    if (own.length + added > phoneLimit)
      return res
        .status(429)
        .json({ error: '同一网络地址最多保留 ' + phoneLimit + ' 集，请先移除已保存的任务' })
    for (const [token, ticket] of replaced) release(token, ticket)
    for (const [token, ticket] of selected) {
      if (tickets.has(token)) continue
      tickets.set(token, ticket)
      if (!queued(ticket)) retain(ticket, hours)
    }
    sweep()
    const result = [...selected].map(([token, ticket]) =>
      device ? entry(token, ticket, hours) : status(token, ticket),
    )
    res
      .status(result.some((t) => t.state === 'preparing' || t.state === 'queued') ? 202 : 200)
      .json(batch ? result : result[0])
  })
  api.get('/:token', (req, res) => {
    const ticket = lookup(req)
    if (!ticket) return res.status(404).json({ error: '下载已过期，请重新准备' })
    res.json(status(req.params.token, ticket))
  })
  api.post('/:token/cancel', (req, res) => {
    const ticket = lookup(req)
    if (!ticket) return res.sendStatus(404)
    if (ticket.readers) return res.status(409).json({ error: '文件正在传输，请在下载完成后移除' })
    if (playing(ticket)) return res.status(409).json({ error: '视频正在播放，请稍后移除' })
    release(req.params.token, ticket)
    sweep()
    res.status(204).end()
  })
  api.get('/:token/file', async (req, res) => {
    const ticket = lookup(req, true)
    if (!ticket) return res.status(404).send('下载已过期，请返回播放页重试')
    if (status(req.params.token, ticket).state !== 'ready') return res.sendStatus(409)
    if (ticket.readers >= 4 || [...tickets.values()].reduce((n, t) => n + t.readers, 0) >= 12)
      return res.sendStatus(429)
    const { item, name, task } = ticket
    if (downloadOptions(db, item.film).get(item.path)?.fingerprint !== item.fingerprint)
      return res.sendStatus(410)
    if (task && !validPhoneFile(root, task.dir, task.progress.bytes)) return res.sendStatus(410)
    const file = task?.output ?? saved(item)
    if (!file && ticket.mode === 'saved') return res.status(410).send('原文件已移动，请重新准备')
    ticket.readers++
    res.on('close', () => {
      ticket.readers--
      if (!closed && ticket.expires <= now()) sweep()
    })
    if (file) {
      res.set('Content-Disposition', phoneAttachment(name))
      res.sendFile(file, { cacheControl: false, dotfiles: 'allow' }, (error) => {
        if (!error || res.headersSent || res.destroyed) return
        res.removeHeader('Content-Disposition')
        res.sendStatus('status' in error && error.status === 416 ? 416 : 410)
      })
      return
    }
    await phoneMedia(item, () =>
      streamPhoneMp4(req, res, item.url, name, get ?? directPool, 'phone-' + req.params.token),
    )
  })
  // Keep parser failures and internal exceptions out of browser responses, including file paths.
  const errors: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error)
    const status = error?.status === 413 ? 413 : error?.status === 400 ? 400 : 500
    res.status(status).json({ error: status === 500 ? '暂时无法准备视频' : '请检查下载请求' })
  }
  api.use(errors)
  function playback(permanent: Pick<ReturnType<typeof installDownloads>, 'savedPaths' | 'playbackFile'>) {
    function* ready(film?: string, path?: string) {
      let options: Map<string, MediaItem> | undefined
      for (const ticket of tickets.values()) {
        const { item, task } = ticket
        if (!task || task.progress.state !== 'ready' || (film && item.film !== film)) continue
        const local = task.playback.path(item.path)
        if ((path && path !== local) || (expired(ticket) && !playing(ticket))) continue
        options ??= downloadOptions(db, item.film, path?.split('/').pop()?.split('.')[0])
        const current = options.get(item.path)
        if (
          current?.fingerprint !== item.fingerprint ||
          current.episode !== item.episode ||
          !compatible(item.version, current.version) ||
          !validPhoneFile(root, task.dir, task.progress.bytes)
        )
          continue
        yield { item, task, local }
      }
    }
    function savedPaths(film: string) {
      const paths = permanent.savedPaths(film)
      for (const { item, local } of ready(film)) {
        if (!paths.has(item.path)) paths.set(item.path, local)
      }
      return paths
    }
    function playbackFile(key: string, req: Request, res: Response) {
      const path = '/media/' + key
      if (!isPhonePlayback(path)) return permanent.playbackFile(key)
      for (const { task } of ready(undefined, path)) {
        task.playback.open(req, res)
        return task.output
      }
    }
    const report: PlaybackReport = (req, path, session, stop) => {
      const match = path && !stop ? ready(undefined, path).next().value?.task : undefined
      for (const task of tasks.values()) task.playback.report(req, session, stop, task === match)
      if (stop && !closed) sweep()
    }
    return { savedPaths, playbackFile, report }
  }
  function close() {
    closed = true
    clearInterval(timer)
    for (const [token, ticket] of tickets) if (!ticket.record) release(token, ticket)
  }
  return Object.assign(close, { playback })
}
