import express, { type Express, type Request } from 'express'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { phoneAttachment, streamPhoneMp4 } from './phone-stream.ts'
import { downloadOptions, type MediaItem } from './download-catalog.ts'
import { safeName } from './download-files.ts'
import { downloadMedia, type FetchMedia } from './download-media.ts'
import { remotePool } from './network.ts'
import { phoneLimit, type PhoneDownload, type PhoneEntry } from './shared/phone.ts'
import type { VideoCache } from './video-cache.ts'

type Preparation = {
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
}
const directPool = remotePool(4)
const idle = 15 * 60_000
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
  { cache, get, prepare = downloadMedia, directory = 'data/phone-temp', now = Date.now }: Options = {},
) {
  const api = express.Router()
  const tickets = new Map<string, Ticket>()
  const tasks = new Map<string, Preparation>()
  let running = 0
  let closed = false
  const root = resolve(directory)
  const discard = (dir: string) =>
    rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() =>
      console.warn('手机临时文件将于下次启动清理'),
    )
  // A pre-existing directory may contain unrelated user files. Only reclaim marked jobs.
  const marker = '.tvhub-phone'
  try {
    if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      for (const dir of readdirSync(root, { withFileTypes: true })) {
        if (!dir.isDirectory() || !/^merge-[a-zA-Z0-9]{6}$/.test(dir.name)) continue
        const path = join(root, dir.name)
        if (lstatSync(join(path, marker), { throwIfNoEntry: false })?.isFile()) void discard(path)
      }
    }
  } catch {
    console.warn('未能检查上次的手机临时文件')
  }
  function merge(item: MediaItem) {
    const key = item.fingerprint

    mkdirSync(root, { recursive: true })
    if (!lstatSync(root).isDirectory()) throw Error('临时文件夹无效')
    const dir = mkdtempSync(join(root, 'merge-'))
    try {
      writeFileSync(join(dir, marker), '', { flag: 'wx' })
    } catch (error) {
      void discard(dir)
      throw error
    }
    const id = 'phone-' + randomUUID()
    const task: Preparation = {
      key,
      dir,
      output: join(dir, 'video.mp4'),
      abort: new AbortController(),
      users: 0,
      progress: { state: 'preparing', done: 0, total: 0, bytes: 0 },
      result: Promise.resolve(),
    }
    tasks.set(key, task)
    running++
    const signal = AbortSignal.any([task.abort.signal, AbortSignal.timeout(2 * 60 * 60_000)])
    task.result = Promise.resolve()
      .then(() =>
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
          for (const ticket of tickets.values()) if (ticket.task === task) ticket.expires = now() + idle
          sweep()
        }
      })
    return task
  }

  function release(token: string, ticket: Ticket) {
    tickets.delete(token)
    const task = ticket.task
    if (!task || --task.users > 0) return
    if (tasks.get(task.key) === task) tasks.delete(task.key)
    task.abort.abort()
    void task.result.then(() => discard(task.dir))
  }
  function queued(ticket: Ticket) {
    return ticket.mode === 'merge' && !ticket.task && !ticket.error
  }
  // Map 保持加入顺序。等待中的任务不创建目录，也不占用准备名额。
  function sweep() {
    for (const [token, ticket] of tickets)
      if (!ticket.readers && ticket.expires <= now()) release(token, ticket)
    for (const ticket of tickets.values()) {
      if (!queued(ticket)) continue
      const { item } = ticket
      const shared = tasks.get(item.fingerprint)
      if (!shared && (running >= 2 || tasks.size >= 4)) continue
      try {
        if (downloadOptions(db, item.film).get(item.path)?.fingerprint !== item.fingerprint) {
          ticket.error = '该线路已失效，请刷新片目'
          continue
        }
        if (saved(item)) {
          ticket.mode = 'saved'
        } else {
          ticket.task = shared ?? merge(item)
          ticket.task.users++
        }
        ticket.expires = now() + idle
      } catch {
        ticket.error = '无法准备临时文件，请重试'
      }
    }
  }
  const timer = setInterval(sweep, 30_000).unref()
  const lookup = (req: Request, file = false) => {
    sweep()
    const ticket = tickets.get(String(req.params.token))
    if (!ticket || ticket.owner !== req.socket.remoteAddress) return
    if (!file && ticket.device && ticket.device !== req.get('X-TVHub-Phone')) return
    touch(ticket)
    return ticket
  }
  function touch(ticket: Ticket) {
    if (queued(ticket) || (ticket.task && ['preparing', 'merging'].includes(ticket.task.progress.state)))
      ticket.expires = now() + idle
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
  function entry(token: string, ticket: Ticket): PhoneEntry {
    const { item } = ticket
    const info = status(token, ticket)
    return {
      ...info,
      film: item.film,
      part: item.path.slice('/media/'.length),
      title: item.name + ' · ' + item.label,
      line: item.code,
      waitingForSpace: (queued(ticket) && tasks.size >= 4) || undefined,
      transferring: ticket.readers > 0 || undefined,
      minutesLeft:
        info.state === 'ready' && !ticket.readers ? Math.ceil((ticket.expires - now()) / 60000) : undefined,
    }
  }
  function browser(req: Request) {
    const id = req.get('X-TVHub-Phone')
    return id && /^[a-f0-9]{32}$/.test(id) ? id : undefined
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
    for (const [token, ticket] of tickets) {
      if (ticket.owner !== req.socket.remoteAddress || device !== ticket.device) continue
      touch(ticket)
      own.push(entry(token, ticket))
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
    const own = [...tickets].filter(([, ticket]) => ticket.owner === owner)
    const options = downloadOptions(db, film)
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
        replaced.set(token, ticket)
      }
      const mode = saved(item) ? 'saved' : path.endsWith('.mp4') ? 'direct' : 'merge'
      const name = (safeName(item.name, 55) + ' - ' + safeName(item.label, 25) + '.mp4').replace(
        /[\uD800-\uDFFF]/gu,
        '_',
      )
      selected.set(randomUUID(), { owner, device, expires: now() + idle, item, name, mode, readers: 0 })
    }
    const added = [...selected.keys()].filter((token) => !tickets.has(token)).length - replaced.size
    if (tickets.size + added > 128) return res.status(429).json({ error: '服务器任务已满，请稍后重试' })
    if (own.length + added > phoneLimit)
      return res
        .status(429)
        .json({ error: '同一网络地址最多保留 ' + phoneLimit + ' 集，请先移除已保存的任务' })
    for (const [token, ticket] of replaced) release(token, ticket)
    for (const [token, ticket] of selected) tickets.set(token, ticket)
    sweep()
    const result = [...selected].map(([token, ticket]) =>
      device ? entry(token, ticket) : status(token, ticket),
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
    const file = task?.output ?? saved(item)
    if (!file && ticket.mode === 'saved') return res.status(410).send('原文件已移动，请重新准备')
    ticket.readers++
    res.on('close', () => {
      ticket.readers--
      ticket.expires = now() + idle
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
    await streamPhoneMp4(req, res, item.url, name, get ?? directPool, 'phone-' + req.params.token)
  })
  // Keep parser failures and internal exceptions out of browser responses, including file paths.
  const errors: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error)
    const status = error?.status === 413 ? 413 : error?.status === 400 ? 400 : 500
    res.status(status).json({ error: status === 500 ? '暂时无法准备视频' : '请检查下载请求' })
  }
  api.use(errors)
  return () => {
    closed = true
    clearInterval(timer)
    for (const [token, ticket] of tickets) release(token, ticket)
  }
}
