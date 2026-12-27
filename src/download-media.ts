import { segmentDecoder } from './hls-key.ts'
import { bandwidth } from './bandwidth.ts'
import { ffmpeg } from './ffmpeg.ts'
import { requireSpace, verifyVideo, type Verification } from './download-files.ts'
import { bytes as trackBytes } from './runtime.ts'
import type { VideoCache } from './video-cache.ts'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { remotePool, readBytes } from './network.ts'
import { planHls, type Plan, type Piece } from './download-hls.ts'
export { parseDownloadList } from './download-hls.ts'

export type TransferOptions = {
  id: string
  cache?: VideoCache
  allowIdentity?: boolean
  verify?: boolean
  planned?: (seconds: number, size?: number) => void
  verified?: (v: Verification) => void
}
export type Progress = { done: number; total: number; bytes: number; merging: boolean }
const requested = Number(process.env.TVHUB_DOWNLOAD_THREADS)
const threads = Number.isInteger(requested) && requested >= 1 && requested <= 32 ? requested : 24
// A separate pool keeps downloads out of the player's connection slots.
const fetchPiece = remotePool(2 * threads)
export type FetchMedia = typeof fetchPiece
const chunkSize = 4 * 1024 * 1024
const maxSize = 64 * 1024 ** 3

async function retry<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    signal.throwIfAborted()
    try {
      return await fn()
    } catch (err: any) {
      if (i >= 3 || /HTTP (?:40[0134]|410)|ENOSPC|EACCES|EPERM|磁盘空间不足/.test(err.message)) throw err
      await sleep((/HTTP (429|503)/.test(err.message) ? 4000 : 500) * 2 ** i, undefined, { signal })
    }
  }
}

// A burst of rate-limit responses should reduce concurrency only once. Let
// existing requests finish, then grow by one slot per successful window.
function transferWindow(signal: AbortSignal) {
  let limit = threads,
    running = 0,
    successes = 0,
    resumeAt = 0
  const waiting: (() => void)[] = []
  function wake() {
    while (running < limit && waiting.length) {
      running++
      waiting.shift()!()
    }
  }
  return async (transfer: () => Promise<number>) => {
    await new Promise<void>((resolve) => {
      waiting.push(resolve)
      wake()
    })
    try {
      signal.throwIfAborted()
      while (resumeAt > Date.now()) await sleep(resumeAt - Date.now(), undefined, { signal })
      const size = await transfer()
      if (limit < threads && Date.now() >= resumeAt && ++successes >= limit) {
        limit++
        successes = 0
      }
      return size
    } catch (err: any) {
      if (/HTTP (429|503)\b/.test(err.message) && Date.now() >= resumeAt) {
        limit = Math.max(1, Math.floor(limit / 2))
        successes = 0
        resumeAt = Date.now() + 4000
      }
      throw err
    } finally {
      running--
      wake()
    }
  }
}

async function planFor(
  url: string,
  signal: AbortSignal,
  get: FetchMedia,
  options?: TransferOptions,
): Promise<Plan> {
  if (/\.mp4(?:\?|$)/i.test(url)) {
    const r = await retry(signal, () =>
      get(url, AbortSignal.any([signal, AbortSignal.timeout(25000)]), 'bytes=0-0'),
    )
    await r.body?.cancel()
    const size = Number(r.headers.get('content-range')?.match(/^bytes 0-0\/(\d+)$/)?.[1])
    const validator = r.headers.get('etag') || r.headers.get('last-modified') || ''
    if (r.status === 200) {
      const total = Number(r.headers.get('content-length'))
      if (total > maxSize) throw Error('单集超过 64 GB')
      return {
        format: 'mp4',
        pieces: [{ url }],
        validator,
        ...(Number.isSafeInteger(total) && total > 0 && !r.headers.has('content-encoding')
          ? { size: total }
          : {}),
      }
    }
    if (r.status !== 206 || !Number.isSafeInteger(size) || size <= 0 || size > maxSize)
      throw Error('MP4 长度或分段响应异常')
    return {
      format: 'mp4',
      size,
      validator,
      pieces: Array.from({ length: Math.ceil(size / chunkSize) }, (_, i) => ({
        url,
        start: i * chunkSize,
        length: Math.min(chunkSize, size - i * chunkSize),
      })),
    }
  }
  return planHls(
    url,
    (input) =>
      retry(signal, async () => {
        const r = await get(input, AbortSignal.any([signal, AbortSignal.timeout(25000)]))
        return { body: (await readBytes(r, 8 * 1024 * 1024)).toString(), base: r.url || input }
      }),
    options?.planned,
    options?.allowIdentity,
  )
}

async function mergeHls(plan: Plan, files: string[], output: string, signal: AbortSignal) {
  // The primary input stays on stdin. An optional audio track is assembled from checked
  // fragments in this job's private directory. No manifest or remote URL goes to FFmpeg.
  const extra: string[] = []
  if (plan.audio) {
    const sound = join(dirname(output), 'track.audio')
    const pieces = files.slice(plan.audio.first)
    signal.throwIfAborted()
    await pipeline(ordered(pieces), createWriteStream(sound), { signal })
    files = files.slice(0, plan.audio.first)
    extra.push('-protocol_whitelist', 'file', '-f', plan.audio.format, '-i', sound)
  }
  signal.throwIfAborted()
  const child = spawn(
    ffmpeg,
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-protocol_whitelist',
      'pipe',
      '-f',
      plan.format,
      '-i',
      'pipe:0',
      ...extra,
      '-map',
      '0:v:0',
      '-map',
      plan.audio ? '1:a:0' : '0:a?',
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      output,
    ],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] },
  )
  const finished = new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(Error('无法启动 FFmpeg，请检查安装目录')))
    child.once('close', (code) => (code === 0 ? resolve() : reject(Error('合并失败，请检查分片或更换线路'))))
  })
  const stop = () => {
    child.kill()
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    const result = await Promise.allSettled([finished, pipeline(ordered(files), child.stdin, { signal })])
    for (const r of result) if (r.status === 'rejected') throw r.reason
  } finally {
    signal.removeEventListener('abort', stop)
  }
}
async function* ordered(files: string[]) {
  for (const file of files) yield* createReadStream(file, { highWaterMark: 512 * 1024 })
}

async function pieceFiles(plan: Plan, work: string) {
  const fingerprint = createHash('sha256').update(JSON.stringify(plan)).digest('hex')
  const previous = join(work, fingerprint)
  // Key changes, byte ranges and paired playlists can give the same URL different bytes.
  // Only resume them under an exact plan fingerprint.
  const hls = !plan.keys && plan.format !== 'mp4' && !plan.audio && !plan.pieces.some((piece) => piece.length)
  const dir = hls ? join(work, 'hls') : previous
  await mkdir(dir, { recursive: true })
  const existing = new Set(await readdir(dir))
  // Older builds stored numeric files under an exact manifest fingerprint.
  // Never infer their identity from the position in a different playlist.
  const legacy =
    hls && (await readdir(work)).includes(fingerprint) ? new Set(await readdir(previous)) : new Set<string>()
  const init = plan.format === 'mov' ? plan.pieces[0].url : ''
  const occurrences = new Map<string, number>()
  return plan.pieces.map(({ url }, i) => {
    let name = String(i)
    if (hls) {
      // Preserve the full URL (including query), initialization context and
      // repeated entries. Inserts elsewhere needn't invalidate all later pieces.
      const index = occurrences.get(url) ?? 0
      occurrences.set(url, index + 1)
      name = createHash('sha256')
        .update(JSON.stringify([plan.format, init, url, index]))
        .digest('hex')
    }
    return {
      path: join(dir, name),
      cached: existing.has(name),
      legacy: legacy.has(String(i)) ? join(previous, String(i)) : undefined,
    }
  })
}

async function fetchToFile(
  plan: Plan,
  piece: Piece,
  file: string,
  signal: AbortSignal,
  get: FetchMedia,
  onData: (bytes: number) => void,
  options?: TransferOptions,
) {
  const range = piece.length ? 'bytes=' + piece.start + '-' + (piece.start! + piece.length - 1) : undefined
  const stream = plan.format === 'mp4' && !range
  const idle = new AbortController()
  const request = AbortSignal.any([signal, idle.signal])
  // Time out stalled reads without imposing a deadline on a healthy large transfer.
  const watch = () => setTimeout(() => idle.abort(new DOMException('请求超时', 'TimeoutError')), 20000)
  let timer = watch()
  const tmp = file + '.part'
  try {
    const encrypted = piece.encryption
    const decoder = encrypted
      ? await segmentDecoder(plan.keys![encrypted.key], encrypted.iv, get, signal)
      : undefined
    request.throwIfAborted()
    const r = await get(piece.url, request, range)
    if (range) {
      const actual = r.headers.get('content-range') || ''
      const total = Number(actual.split('/')[1])
      const mp4 = plan.format === 'mp4'
      const validator = r.headers.get('etag') || r.headers.get('last-modified') || ''
      if (
        r.status !== 206 ||
        !Number.isSafeInteger(total) ||
        total < piece.start! + piece.length! ||
        actual !== range.replace('=', ' ') + '/' + total ||
        r.headers.has('content-encoding') ||
        (mp4 && (total !== plan.size || validator !== plan.validator))
      ) {
        await r.body?.cancel()
        throw Error(mp4 ? 'MP4 文件已变化或分段返回异常' : 'HLS 字节范围分片格式异常')
      }
    }
    if (
      stream &&
      plan.validator &&
      (r.headers.get('etag') || r.headers.get('last-modified') || '') !== plan.validator
    ) {
      await r.body?.cancel()
      throw Error('MP4 文件标识发生变化，请重新尝试')
    }
    let length = 0,
      spaceCheck = 0
    async function* chunks() {
      for await (const data of r.body!) {
        timer.refresh()
        length += data.byteLength
        if (length > (stream ? maxSize : 48 * 1024 * 1024)) throw Error('视频分片过大')
        onData(data.byteLength)
        if (options) {
          trackBytes('download', data.byteLength)
          clearTimeout(timer)
          if (stream && length - spaceCheck >= 32 * 1024 * 1024) {
            await requireSpace(dirname(file), Math.max(length, plan.size || 0))
            spaceCheck = length
          }
          await bandwidth.pace(options.id, data.byteLength, signal)
          timer = watch()
        }
        yield decoder ? decoder.update(data) : data
      }
      if (decoder) {
        try {
          yield decoder.final()
        } catch {
          throw Error('无法读取加密的 HLS 分片')
        }
      }
    }
    await pipeline(chunks(), createWriteStream(tmp, { highWaterMark: 256 * 1024 }), { signal: request })
    const expected = Number(r.headers.get('content-length'))
    if (
      !length ||
      (piece.length && length !== piece.length) ||
      (expected && !r.headers.get('content-encoding') && length !== expected)
    )
      throw Error('分片不完整')
    await rename(tmp, file)
    return length
  } finally {
    clearTimeout(timer)
  }
}

export async function downloadMedia(
  url: string,
  work: string,
  output: string,
  signal: AbortSignal,
  report: (progress: Progress, received: number) => void,
  get: FetchMedia = fetchPiece,
  options?: TransferOptions,
) {
  let seconds = 0
  const plan = await planFor(
    url,
    signal,
    get,
    options
      ? {
          ...options,
          planned: (s) => {
            seconds = s
            options.planned?.(s)
          },
        }
      : undefined,
  )
  if (plan.size) options?.planned?.(0, plan.size)
  const init = plan.format === 'mov' ? plan.pieces[0].url : ''
  const entries = await pieceFiles(plan, work)
  // Playback expects the original ciphertext, while downloaded TS files are already decoded.
  const cache =
    plan.keys || plan.audio || (plan.format !== 'mp4' && plan.pieces.some((p) => p.length))
      ? undefined
      : options?.cache
  // After a bad merge or a corrupt file, a user-initiated retry must be
  // able to replace the suspect bytes. Keep the originals until a fresh
  // piece is complete and retain progress if this recovery is paused.
  const invalid = join(work, 'invalid-before')
  const cutoff = await stat(invalid).then(
    (s) => s.mtimeMs,
    () => 0,
  )
  if (options) await requireSpace(work, plan.size || 0)
  let checkedSpace = Date.now(),
    checkedBytes = 0
  const files = entries.map((entry) => entry.path)
  let done = 0,
    bytes = 0,
    audioBytes = 0,
    received = 0,
    pending = 0,
    next = 0
  const total = files.length
  const halt = new AbortController()
  const active = AbortSignal.any([signal, halt.signal])
  const transfer = transferWindow(active)
  const progress = () => report({ done, total, bytes: bytes + pending, merging: false }, received)
  async function worker() {
    while (next < total) {
      active.throwIfAborted()
      const i = next++,
        { path, cached, legacy } = entries[i],
        piece = plan.pieces[i]
      if (!cached && legacy) await rename(legacy, path)
      const previous = cached || legacy ? await stat(path) : undefined
      let size = previous && previous.mtimeMs > cutoff ? previous.size : 0
      if (!size || (piece.length && piece.length !== size)) {
        const saved =
          !cutoff && cache && (piece.length || plan.format !== 'mp4')
            ? await cache.cached(
                piece.url,
                url,
                init,
                piece.length
                  ? { start: piece.start!, size: piece.length, total: plan.size!, validator: plan.validator }
                  : undefined,
              )
            : undefined
        if (saved) {
          await writeFile(path + '.part', saved)
          await rename(path + '.part', path)
          size = saved.length
        } else
          size = await retry(active, () =>
            transfer(async () => {
              let partial = 0
              try {
                const fetch = () =>
                  fetchToFile(
                    plan,
                    piece,
                    path,
                    active,
                    get,
                    (n) => {
                      partial += n
                      pending += n
                      received += n
                    },
                    options,
                  )
                return options ? await bandwidth.run(piece.url, active, fetch, options.id) : await fetch()
              } finally {
                pending -= partial
              }
            }),
          )
      }
      if (options && (piece.length || plan.format !== 'mp4'))
        cache?.publish(options.id, piece.url, path, piece.start || 0, size, plan.size)
      bytes += size
      if (plan.audio && i >= plan.audio.first) audioBytes += size
      if (options && (Date.now() - checkedSpace > 4000 || bytes - checkedBytes > 64 * 1024 * 1024)) {
        checkedSpace = Date.now()
        checkedBytes = bytes
        await requireSpace(work, Math.max(bytes, plan.size || 0))
      }
      if (bytes > maxSize) throw Error('单集超过 64 GB')
      done++
      progress()
    }
  }
  // Wait for all writers to stop before allowing a retry or deleting the partial files.
  const timer = setInterval(progress, 1000)
  const workers = Array.from({ length: Math.min(threads, total) }, () =>
    worker().catch((e) => {
      halt.abort(e)
    }),
  )
  await Promise.all(workers)
  clearInterval(timer)
  if (active.aborted) progress()
  active.throwIfAborted()
  if (options) await requireSpace(work, bytes + audioBytes)
  report({ done, total, bytes, merging: true }, received)
  const tmp = join(work, 'result.mp4')
  let size: number
  try {
    if (plan.format === 'mp4') {
      const first = createReadStream(files[0], { start: 0, end: 11 })
      const header = await first.toArray()
      if (Buffer.concat(header).toString('ascii', 4, 8) !== 'ftyp') throw Error('无效的 MP4 视频')
      if (total === 1) await copyFile(files[0], tmp)
      else await pipeline(ordered(files), createWriteStream(tmp), { signal })
    } else await mergeHls(plan, files, tmp, signal)
    signal.throwIfAborted()
    size = (await stat(tmp)).size
    if (!size || (plan.size && plan.size !== size)) throw Error('输出文件为空或大小不符')
    if (options?.verify) {
      const verification = await verifyVideo(tmp, seconds, signal)
      if (plan.audio && !verification.audio) throw Error('成片校验失败，缺少独立音轨')
      options.verified?.(verification)
    }
    signal.throwIfAborted()
    await rename(tmp, output)
  } catch (e) {
    const message = e instanceof Error ? e.message : ''
    if (
      !signal.aborted &&
      /合并失败|成片校验失败|成片时长与清单不符|无效的 MP4|输出文件为空或大小不符/.test(message)
    ) {
      await writeFile(invalid, '').catch(() => {})
    }
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }
  await rm(work, { recursive: true, force: true }).catch(() => {})
  return size
}
