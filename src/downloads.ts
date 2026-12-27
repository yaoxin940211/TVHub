import express, { type Express } from 'express'
import { randomUUID } from 'node:crypto'
import { withMedia } from './egress.ts'
import { existsSync, mkdirSync, statSync, lstatSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join, resolve, delimiter } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { downloadMedia, type Progress } from './download-media.ts'
import {
  downloadOptions,
  resolveDownload,
  findUpdates,
  mediaFingerprint,
  type Follow,
  type MediaItem,
  type DownloadInfo,
} from './download-catalog.ts'
import { ensureDir, subfolder, libraryPath, within, type Verification } from './download-files.ts'
import { bandwidth, settingsFor, allowedTime, speedLimit, defaults } from './bandwidth.ts'
import { reason } from './network.ts'
import { refreshRecord } from './vod.ts'
import { logEvent } from './runtime.ts'
import type { VideoCache } from './video-cache.ts'

import type { State, Config, Queue } from './shared/downloads.ts'
type Job = DownloadInfo &
  Progress & {
    id: string
    file: string
    state: State
    error: string
    speed: number
    priority: number
    root: string
    limitKB: number
    retries: number
    retryAt: number
    duration?: number
    size?: number
    verified?: Verification
  }
function resolveRoots(dir: string) {
  const extras = (process.env.TVHUB_DOWNLOAD_DIRS || '')
    .split(delimiter)
    .filter((s) => s.trim())
    .map((s) => resolve(s.trim()))
  return [...new Set([resolve(dir), ...extras])]
}
function validJob(job: Job) {
  return (
    /^[a-f\d-]{36}$/.test(job.id) &&
    job.file.endsWith(' [' + job.id.slice(0, 8) + '].mp4') &&
    !job.file.split(/[\\/]/).some((c) => !c || c === '..' || c === '.' || /[<>:"|?*]/.test(c))
  )
}
function withoutUrl({ url, ...rest }: MediaItem) {
  return rest
}
export function installDownloads(
  app: Express,
  library: DatabaseSync,
  directory = resolve('downloads'),
  run = downloadMedia,
  cache?: VideoCache,
) {
  const roots = resolveRoots(directory)
  mkdirSync(directory, { recursive: true })
  const store = new DatabaseSync(join(directory, '.queue.db'))
  store.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
   CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS config(key TEXT PRIMARY KEY,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS follows(film TEXT PRIMARY KEY,data TEXT NOT NULL)`)
  const persist = store.prepare(
    'INSERT INTO jobs VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
  )
  const save = (job: Job) => persist.run(job.id, JSON.stringify(job))
  const jobs = new Map<string, Job>()
  const saved = new Map<string, Job>()
  const playbackId = (job: Job) => mediaFingerprint(job.id).slice(0, 24)
  const follows = new Map<string, Follow>()
  const active = new Map<string, AbortController>()
  const transfers = new Map<string, Promise<void>>()
  const removing = new Set<string>()
  const scheduled = new Set<string>()
  let config: Config = { ...defaults, root: roots[0], folder: '' }
  const storedConfig = store.prepare("SELECT data FROM config WHERE key='settings'").get()
  if (storedConfig)
    try {
      const settings = JSON.parse(String(storedConfig.data))
      config = {
        ...settingsFor(settings),
        root: roots.includes(settings.root) ? settings.root : roots[0],
        folder: subfolder(settings.folder),
      }
    } catch {}
  bandwidth.settings = config
  function partial(job: Job) {
    return within(job.root, join('.partial', job.id))
  }
  const location = (job: Job) => {
    if (!roots.includes(job.root)) throw Error('原保存目录未配置，请恢复原目录')
    return within(job.root, job.file)
  }
  function update(job: Job, state: State, error = '') {
    if (state === 'done') saved.set(playbackId(job), job)
    else if (job.state === 'done') saved.delete(playbackId(job))
    job.state = state
    job.error = error
    job.speed = 0
    job.merging = state === 'merging'
    save(job)
    jobs.set(job.id, job)
  }
  function follow(f: Follow) {
    store.prepare('INSERT OR REPLACE INTO follows VALUES(?,?)').run(f.film, JSON.stringify(f))
    follows.set(f.film, f)
  }
  for (const row of store.prepare('SELECT data FROM follows').all()) {
    const f = JSON.parse(String(row.data)) as Follow
    follows.set(f.film, f)
  }
  let order = 0
  for (const row of store.prepare('SELECT data FROM jobs ORDER BY rowid').all()) {
    const job = JSON.parse(String(row.data)) as Job
    if (!validJob(job)) continue
    job.root ??= roots[0]
    job.limitKB ??= 0
    job.priority ??= order
    job.retries ??= 0
    job.retryAt ??= 0
    order = Math.max(order, job.priority + 1)
    if (!roots.includes(job.root)) {
      update(job, 'failed', '原保存目录未配置，请恢复原目录')
      continue
    }
    const file = location(job)
    if (existsSync(file)) {
      if (job.state !== 'done' || !job.bytes) job.bytes = statSync(file).size
      update(job, 'done')
    } else if (job.state === 'done') update(job, 'failed', '文件已移动或删除')
    else if (['downloading', 'merging'].includes(job.state)) update(job, 'queued')
    else jobs.set(job.id, job)
  }
  function add(item: MediaItem) {
    if ([...jobs.values()].some((j) => j.fingerprint === item.fingerprint)) return
    const id = randomUUID()
    const job: Job = {
      ...withoutUrl(item),
      id,
      file: libraryPath(item, id, config.folder),
      root: config.root,
      state: 'queued',
      error: '',
      speed: 0,
      bytes: 0,
      total: 0,
      done: 0,
      merging: false,
      priority: order++,
      limitKB: 0,
      retries: 0,
      retryAt: 0,
    }
    update(job, 'queued')
  }
  function scan() {
    let count = 0
    for (const f of follows.values()) {
      const updates = findUpdates(f, downloadOptions(library, f.film))
      if (!updates.length) continue
      for (const item of updates.slice(0, 500)) {
        add(item)
        f.seen.push(item.episode)
        count++
      }
      follow(f)
    }
    if (count) logEvent('追剧', '已发现 ' + count + ' 个更新')
  }
  const waiting = (job: Job, err: string) => {
    job.retryAt = Date.now() + Math.min(900000, 15000 * 2 ** Math.min(job.retries, 6))
    job.retries++
    update(job, 'waiting', err)
  }
  async function start(job: Job) {
    const controller = new AbortController()
    active.set(job.id, controller)
    bandwidth.setJob(job.id, job.limitKB)
    try {
      update(job, 'downloading')
      const file = location(job)
      mkdirSync(job.root, { recursive: true })
      if (dirname(job.file) !== '.') ensureDir(job.root, dirname(job.file))
      const work = ensureDir(job.root, join('.partial', job.id))
      let at = Date.now(),
        last = 0
      let refreshed = false
      for (;;) {
        const item = resolveDownload(downloadOptions(library, job.film), job)
        Object.assign(job, withoutUrl(item))
        save(job)
        try {
          const size = await withMedia(
            {
              kind: '电脑下载',
              name: item.name + ' · ' + item.label,
              line: '#' + item.source + ' · ' + item.code,
            },
            () =>
              run(
                item.url,
                work,
                file,
                controller.signal,
                (progress, received) => {
                  Object.assign(job, progress)
                  const elapsed = Date.now() - at
                  if (elapsed >= 750) {
                    job.speed = Math.max(0, Math.round(((received - last) * 1000) / elapsed))
                    at = Date.now()
                    last = received
                  }
                  if (progress.merging) update(job, 'merging')
                },
                undefined,
                {
                  id: job.id,
                  cache,
                  allowIdentity: true,
                  verify: true,
                  planned: (seconds, size) => {
                    if (
                      seconds &&
                      job.duration &&
                      Math.abs(seconds - job.duration) > Math.max(10, job.duration * 0.05)
                    )
                      throw Error('时长发生明显变化，请重新选择版本')
                    if (seconds) job.duration = seconds
                    job.size = size
                    save(job)
                  },
                  verified: (v) => {
                    if (
                      job.duration &&
                      Math.abs(v.duration - job.duration) > Math.max(10, job.duration * 0.05)
                    )
                      throw Error('成片与原任务时长不符，请重新选择版本')
                    job.verified = v
                  },
                },
              ),
          )
          job.bytes = size
          job.retries = 0
          job.retryAt = 0
          update(job, 'done')
          logEvent('下载', job.title + ' · 已完成')
          break
        } catch (error) {
          if (
            controller.signal.aborted ||
            refreshed ||
            run !== downloadMedia ||
            !/HTTP (401|403|404|410)/.test(reason(error))
          )
            throw error
          refreshed = true
          if (!(await refreshRecord(library, job.film, job.path))) throw error
          controller.signal.throwIfAborted()
          last = 0
        }
      }
    } catch (e) {
      const message = reason(e)
      if (controller.signal.aborted) update(job, scheduled.has(job.id) ? 'queued' : 'paused')
      else if (/ENOSPC|磁盘空间不足/.test(message)) update(job, 'paused', '磁盘空间不足，释放空间后请继续')
      else if (
        /ECONN|ENET|EHOST|EAI_AGAIN|UND_ERR|超时|网络|fetch failed|ENOTFOUND|HTTP (429|5\d\d)/i.test(message)
      )
        waiting(job, message)
      else update(job, 'failed', message)
      if (!controller.signal.aborted) logEvent('下载', job.title + ' · ' + job.error)
    } finally {
      cache?.unpublish(job.id)
      scheduled.delete(job.id)
      active.delete(job.id)
      transfers.delete(job.id)
      bandwidth.setJob(job.id, 0)
      queueMicrotask(pump)
    }
  }
  let timer: NodeJS.Timeout | undefined,
    nextScan = 0
  const sorted = () => [...jobs.values()].sort((a, b) => a.priority - b.priority)
  function pump() {
    clearTimeout(timer)
    if (!store.isOpen) return
    const now = Date.now()
    if (follows.size && now >= nextScan) {
      nextScan = now + 10 * 60000
      try {
        scan()
      } catch (e) {
        logEvent('追剧', reason(e))
      }
    }
    const allowed = allowedTime(config)
    if (!allowed) {
      for (const [id, c] of active)
        if (jobs.get(id)?.state === 'downloading') {
          scheduled.add(id)
          c.abort()
        }
    } else {
      for (const job of sorted()) {
        if (active.size >= config.parallel) break
        if (job.state === 'waiting' && job.retryAt <= now) update(job, 'queued')
        if (job.state === 'queued' && !active.has(job.id) && !removing.has(job.id)) {
          const running = start(job)
          if (active.has(job.id)) transfers.set(job.id, running)
        }
      }
    }
    if (
      follows.size ||
      [...jobs.values()].some((j) => ['queued', 'downloading', 'waiting'].includes(j.state))
    )
      timer = setTimeout(pump, 10000).unref()
  }
  const summary = () => ({
    jobs: active.size,
    queued: [...jobs.values()].filter((j) => j.state === 'waiting' || j.state === 'queued').length,
    failed: [...jobs.values()].filter((j) => j.state === 'failed').length,
    speed: [...jobs.values()].reduce((n, j) => n + j.speed, 0),
    ...bandwidth.status(),
  })
  function list(): Queue {
    return {
      directory: join(config.root, config.folder),
      roots,
      settings: config,
      scheduled: !allowedTime(config),
      stats: summary(),
      follows: [...follows.values()].map((f) => ({ film: f.film, name: f.name })),
      jobs: sorted().map(
        ({
          id,
          title,
          state,
          file,
          bytes,
          done,
          total,
          speed,
          error,
          film,
          limitKB,
          size,
          retryAt,
          verified,
          path,
          episode,
          category,
        }) => ({
          id,
          title,
          state,
          file,
          bytes,
          done,
          total,
          speed,
          error,
          film,
          limitKB,
          size,
          retryAt,
          verified,
          path,
          episode,
          category,
        }),
      ),
    }
  }
  const api = express.Router()
  app.use('/api/downloads', api)
  api.use(
    (req, res, next) => {
      if (
        !res.locals.local ||
        (req.method !== 'GET' &&
          req.method !== 'HEAD' &&
          (req.get('X-TVHub') !== '1' ||
            (req.get('Origin') && req.get('Origin') !== 'http://' + req.get('host'))))
      )
        return res.status(403).json({ error: '请在服务电脑上通过 127.0.0.1 或 localhost 管理下载' })
      next()
    },
    express.json({ limit: '64kb' }),
  )
  api.get('/', (_req, res) => res.json(list()))
  api.get(['/:id/file', '/:id/play'], (req, res) => {
    const job = jobs.get(String(req.params.id))
    if (!job || job.state !== 'done') return res.sendStatus(404)
    const file = location(job)
    if (!existsSync(file)) {
      update(job, 'failed', '文件已移动或删除')
      return res.sendStatus(404)
    }
    if (req.path.endsWith('/play')) return res.type('video/mp4').sendFile(job.file, { root: job.root })
    res.download(job.file, basename(job.file), { root: job.root })
  })
  function control(job: Job, action: string, value: unknown) {
    const { id } = job
    if (action === 'pause' && job.state === 'downloading') {
      scheduled.delete(id)
      active.get(id)?.abort()
    } else if (action === 'pause' && ['queued', 'waiting'].includes(job.state)) update(job, 'paused')
    else if (action === 'resume' && ['paused', 'failed', 'waiting'].includes(job.state)) {
      job.retries = 0
      job.retryAt = 0
      update(job, 'queued')
    } else if (action === 'alternate' && ['failed', 'waiting', 'paused'].includes(job.state)) {
      const alternative = resolveDownload(downloadOptions(library, job.film), job, true)
      if ([...jobs.values()].some((j) => j !== job && j.fingerprint === alternative.fingerprint))
        throw Error('此线路已有下载任务')
      Object.assign(job, withoutUrl(alternative))
      job.retries = 0
      job.retryAt = 0
      update(job, 'queued')
    } else if (action === 'limit') {
      job.limitKB = speedLimit(value)
      if (active.has(id)) bandwidth.setJob(id, job.limitKB)
      save(job)
    } else if ((action === 'up' || action === 'down') && job.state === 'queued') {
      const queued = sorted().filter((j) => j.state === 'queued')
      const other = queued[queued.indexOf(job) + (action === 'up' ? -1 : 1)]
      if (!other) return false
      const priority = job.priority
      job.priority = other.priority
      other.priority = priority
      save(job)
      save(other)
    } else if (action === 'top' && job.state === 'queued') {
      job.priority = (sorted()[0]?.priority || 0) - 1
      save(job)
    } else return false
    return true
  }
  api.post('/', async (req, res) => {
    try {
      const { action, id, film, paths, value, ids } = req.body || {}
      if (action === 'add' || action === 'follow') {
        if (typeof film !== 'string' || !Array.isArray(paths) || !paths.length || paths.length > 500)
          throw Error('每批请选择 1 至 500 集')
        const entries = downloadOptions(library, film)
        const items = [...new Set<string>(paths)].map((path) => {
          const item = entries.get(path)
          if (!item) throw Error('选集已变化，请重新选择')
          return item
        })
        if (action === 'follow') {
          const { source, code, name } = items[0]
          if (items.some((x) => x.source !== source || x.code !== code)) throw Error('请选择同一条播放线路')
          const seen = [...entries.values()]
            .filter((x) => x.source === source && x.code === code)
            .map((x) => x.episode)
          follow({ film, name, source, code, seen })
        }
        for (const item of items) add(item)
      } else if (action === 'unfollow') {
        if (!follows.has(film)) throw Error('追剧记录不存在')
        store.prepare('DELETE FROM follows WHERE film=?').run(film)
        follows.delete(film)
      } else if (action === 'scan') {
        scan()
        nextScan = Date.now() + 600000
      } else if (action === 'settings') {
        const settings = settingsFor(value)
        if (!roots.includes(value.root)) throw Error('无效的下载根目录')
        const next = { ...settings, root: value.root, folder: subfolder(value.folder) }
        mkdirSync(next.root, { recursive: true })
        if (next.folder) ensureDir(next.root, next.folder)
        store.prepare("INSERT OR REPLACE INTO config VALUES('settings',?)").run(JSON.stringify(next))
        config = next
        bandwidth.settings = next
      } else {
        const selection = Array.isArray(ids) ? [...new Set<string>(ids)] : [id]
        if (!selection.length || selection.length > 500) throw Error('请选择 1 至 500 个任务')
        const targets = selection
          .map((key) => jobs.get(key))
          .filter((j): j is Job => !!j && !removing.has(j.id))
        let count = 0
        if (action === 'remove') {
          // Reserve the entire selection before any abort. A finishing
          // worker schedules pump(), which must skip the rest of the batch.
          for (const { id } of targets) removing.add(id)
          try {
            for (const { id } of targets) active.get(id)?.abort()
            await Promise.all(targets.map((j) => transfers.get(j.id)))
            for (const job of targets) {
              if (roots.includes(job.root) && existsSync(partial(job))) {
                await rm(ensureDir(job.root, join('.partial', job.id)), { recursive: true, force: true })
              }
              store.prepare('DELETE FROM jobs WHERE id=?').run(job.id)
              jobs.delete(job.id)
              saved.delete(playbackId(job))
              count++
            }
          } finally {
            for (const { id } of targets) removing.delete(id)
          }
        } else {
          for (const job of targets) if (control(job, action, value)) count++
          if (action === 'pause')
            await Promise.all(
              targets.filter((j) => j.state === 'downloading').map((j) => transfers.get(j.id)),
            )
        }
        if (!count) throw Error('没有符合条件的任务，请刷新后重试')
      }
      pump()
      res.json(list())
    } catch (e) {
      res.status(400).json({ error: reason(e) })
    }
  })
  pump()
  function checkedFile(job: Job) {
    if (job.state !== 'done' || removing.has(job.id)) return
    const file = location(job)
    const actual = realpathSync(file)
    const stat = lstatSync(file)
    if (
      actual === within(realpathSync(job.root), job.file) &&
      stat.isFile() &&
      stat.size &&
      stat.size === job.bytes
    )
      return actual
  }
  function completedFile(item: MediaItem) {
    for (const job of saved.values()) {
      if (job.film !== item.film) continue
      try {
        resolveDownload(new Map([[item.path, item]]), job)
        const file = checkedFile(job)
        if (file) return file
      } catch {}
    }
  }
  function playbackPath(path: string, id: string) {
    return path.replace(/\.(mp4|m3u8)$/, '.' + id + '.mp4')
  }
  function savedPaths(film: string) {
    const paths = new Map<string, string>()
    let options: Map<string, MediaItem> | undefined
    for (const [id, job] of saved) {
      if (job.film !== film) continue
      options ??= downloadOptions(library, film)
      try {
        const item = resolveDownload(options, job)
        if (checkedFile(job)) paths.set(item.path, playbackPath(item.path, id))
      } catch {}
    }
    return paths
  }
  // Recheck the enabled catalog and file on every range request, including stale links.
  function playbackFile(key: string) {
    const [mediaKey, id] = key.split('.')
    const job = saved.get(id)
    if (!job) return
    try {
      const options = downloadOptions(library, job.film, mediaKey)
      const item = resolveDownload(options, job)
      if (playbackPath(item.path, id) === '/media/' + key) return checkedFile(job)
    } catch {}
  }
  return Object.assign(store, { summary, savedPaths, playbackFile, completedFile })
}
