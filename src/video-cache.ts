import { bytes as traffic } from './runtime.ts'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, statfs, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Response } from 'undici'
import type { FetchMedia } from './download-media.ts'

const digest = (url: string) => createHash('sha256').update(url).digest('hex')
type SavedList = { root: string; parts: string[]; pinned: boolean; at: number; init?: string }
const GB = 1024 ** 3
const block = 4 * 1024 ** 2
const maxUnknown = 16 * 1024 ** 2
type Part = { id: string; path: string; start: number; size: number; total: number; validator?: string }
// Persist a digest of the HTTP representation validator alongside each
// completed block. Never store URL parameters or raw ETags on disk.
function identity(r: Response) {
  const value = r.headers.get('etag') || r.headers.get('last-modified')
  return value ? digest(value) : undefined
}

function validLimit(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value * GB) && Number.isInteger(value) && value >= 0
  )
}

// Files are immutable. A completed filename contains enough information to rebuild
// the byte-range index after a restart without persisting URLs or access tokens.
export class VideoCache {
  private limitGB = 50
  private bytes = 0
  private generation = 0
  private clearing = 0
  private lru = new Set<Part>()
  private byUrl = new Map<string, Set<Part>>()
  private pending: Promise<void>
  private warning = ''
  readonly ready: Promise<void>

  private partial = new Map<
    string,
    Map<string, { job: string; path: string; start: number; end: number; total: number; mp4: boolean }>
  >()
  publish(job: string, url: string, path: string, start: number, size: number, total?: number) {
    const key = digest(url)
    let blocks = this.partial.get(key)
    if (!blocks) this.partial.set(key, (blocks = new Map()))
    blocks.set(job + '-' + start, { job, path, start, end: start + size, total: total || size, mp4: !!total })
  }
  unpublish(job: string) {
    for (const [key, blocks] of this.partial) {
      for (const [id, block] of blocks) if (block.job === job) blocks.delete(id)
      if (!blocks.size) this.partial.delete(key)
    }
  }
  private async inProgress(id: string, range?: string) {
    const blocks = this.partial.get(id)
    if (!blocks) return
    const match = range?.match(/^bytes=(\d+)-(\d*)$/)
    if (range && !match) return
    const start = Number(match?.[1]) || 0
    for (const item of blocks.values()) {
      if (
        (item.mp4 && !range) ||
        start < item.start ||
        start >= item.end ||
        item.end - item.start > 48 * 1024 * 1024
      )
        continue
      const end = match?.[2] ? Math.min(item.end, Number(match[2]) + 1) : item.end
      if (end <= start) continue
      const body = await readFile(item.path).catch(() => undefined)
      if (!body || body.length !== item.end - item.start) return
      this.hits++
      traffic('cache', end - start)
      return new Response(body.subarray(start - item.start, end - item.start), {
        status: range ? 206 : 200,
        headers: {
          'content-length': String(end - start),
          'accept-ranges': 'bytes',
          ...(range ? { 'content-range': 'bytes ' + start + '-' + (end - 1) + '/' + item.total } : {}),
        },
      })
    }
  }
  private manifests = new Map<string, SavedList>()
  private protectedParts = new Set<string>()
  private manifestTimer?: NodeJS.Timeout
  private hits = 0
  private misses = 0

  metrics() {
    return {
      hits: this.hits,
      misses: this.misses,
      pinned: [...this.manifests.values()].filter((m) => m.pinned).length,
      files: this.lru.size,
    }
  }
  private protect() {
    this.protectedParts.clear()
    for (const row of this.manifests.values())
      if (row.pinned) {
        this.protectedParts.add(row.root)
        for (const hash of row.parts) this.protectedParts.add(hash)
      }
  }
  private saveLists() {
    clearTimeout(this.manifestTimer)
    return this.enqueue(async () => {
      const tmp = join(this.dir, 'lists.tmp')
      await writeFile(tmp, JSON.stringify([...this.manifests.values()]))
      await rename(tmp, join(this.dir, 'lists.json'))
    })
  }
  remember(url: string, parts: string[], init = '') {
    if (!this.limitGB || this.clearing || !parts.length || parts.length > 50000) return
    const root = digest(url)
    const previous = this.manifests.get(root)
    const row = {
      root,
      parts: [...new Set(parts.map(digest))],
      pinned: !!previous?.pinned,
      at: Date.now(),
      init: init ? digest(init) : '',
    }
    this.manifests.delete(root)
    this.manifests.set(root, row)
    let entries = 0
    for (const r of [...this.manifests.values()].reverse()) {
      entries += r.parts.length
      if (!r.pinned && (entries > 180000 || this.manifests.size > 500) && r !== row)
        this.manifests.delete(r.root)
    }
    if (previous?.pinned) this.protect()
    clearTimeout(this.manifestTimer)
    this.manifestTimer = setTimeout(() => void this.saveLists().catch(() => {}), 1200).unref()
  }
  isPinned(url: string) {
    return !!this.manifests.get(digest(url))?.pinned
  }
  async pin(url: string, value: boolean) {
    await this.ready
    if (!this.limitGB || this.clearing) throw Error('请先开启视频缓存')
    const root = digest(url)
    const row = this.manifests.get(root) ?? { root, parts: [], pinned: false, at: Date.now() }
    if (value && !row.pinned && this.metrics().pinned >= 100) throw Error('最多固定 100 集')
    row.pinned = value
    this.manifests.set(root, row)
    this.protect()
    await this.saveLists()
  }
  private fraction(id: string) {
    const list = this.byUrl.get(id)
    if (!list?.size) return 0
    const parts = [...list].sort((a, b) => a.start - b.start)
    let size = 0,
      end = 0
    for (const p of parts) {
      size += Math.max(0, p.start + p.size - Math.max(p.start, end))
      end = Math.max(end, p.start + p.size)
    }
    return Math.min(1, size / parts[0].total)
  }
  coverage(url: string) {
    const root = digest(url)
    const values = this.manifests.get(root)?.parts
    return values?.length
      ? values.reduce((sum, id) => sum + this.fraction(id), 0) / values.length
      : this.fraction(root)
  }
  // Downloads may reuse a fully cached range only after matching the
  // representation validator, or the exact HLS playlist/init context.
  async cached(
    url: string,
    root: string,
    init: string,
    range?: { start: number; size: number; total: number; validator?: string },
  ) {
    await this.ready
    if (this.clearing || !this.limitGB) return
    const id = digest(url),
      parts = this.byUrl.get(id)
    if (!parts?.size) return
    const total = parts.values().next().value!.total
    if (range) {
      if (
        !range.validator ||
        parts.values().next().value!.validator !== digest(range.validator) ||
        total !== range.total
      )
        return
    } else {
      const list = this.manifests.get(digest(root))
      if (
        !list ||
        list.init !== (init ? digest(init) : '') ||
        !list.parts.includes(id) ||
        total > 48 * 1024 * 1024
      )
        return
    }
    let pos = range?.start ?? 0
    const end = range ? pos + range.size : total
    const chunks: Buffer[] = []
    for (const p of [...parts].sort((a, b) => a.start - b.start)) {
      if (p.start > pos) return
      if (p.start + p.size <= pos) continue
      const saved = await this.local(p)
      if (!saved) return
      const stop = Math.min(end, p.start + p.size)
      chunks.push(saved.subarray(pos - p.start, stop - p.start))
      pos = stop
      if (pos === end) {
        const data = Buffer.concat(chunks)
        this.hits++
        traffic('cache', data.length)
        return data
      }
    }
  }

  constructor(private dir = 'data/video-cache') {
    this.ready = this.pending = this.restore().catch(() => {
      this.warning = '无法读取缓存目录，请检查磁盘空间和权限。'
    })
  }

  status() {
    return { limitGB: this.limitGB, bytes: this.bytes, warning: this.warning }
  }

  private add(p: Part) {
    let parts = this.byUrl.get(p.id)
    if (!parts) this.byUrl.set(p.id, (parts = new Set()))
    parts.add(p)
    this.lru.add(p)
    this.bytes += p.size
  }

  private async remove(p: Part) {
    await rm(p.path, { force: true })
    if (!this.lru.delete(p)) return
    this.bytes -= p.size
    const parts = this.byUrl.get(p.id)!
    parts.delete(p)
    if (!parts.size) this.byUrl.delete(p.id)
  }

  private async trim(max: number) {
    for (const p of this.lru) {
      if (this.bytes <= max) break
      if (this.protectedParts.has(p.id)) continue
      await this.remove(p)
    }
  }

  private async restore() {
    await mkdir(this.dir, { recursive: true })
    const files = await readdir(this.dir, { withFileTypes: true })
    try {
      const lists: SavedList[] = JSON.parse(await readFile(join(this.dir, 'lists.json'), 'utf8'))
      for (const l of lists)
        if (Array.isArray(l.parts) && /^[a-f0-9]{64}$/.test(l.root)) this.manifests.set(l.root, l)
      this.protect()
    } catch {}
    const saved: (Part & { time: number })[] = []
    if (files.some((f) => f.name === 'limit.json')) {
      const value = Number(await readFile(join(this.dir, 'limit.json'), 'utf8'))
      if (validLimit(value)) this.limitGB = value
    }
    for (let i = 0; i < files.length; i += 32) {
      await Promise.all(
        files.slice(i, i + 32).map(async (f) => {
          if (!f.isFile()) return
          const path = join(this.dir, f.name)
          if (f.name === 'write.tmp' || f.name === 'limit.tmp' || f.name === 'lists.tmp')
            return rm(path, { force: true })
          const match = /^([a-f0-9]{64})\.(\d+)\.(\d+)\.(\d+)(?:\.([a-f0-9]{64}))?\.bin$/.exec(f.name)
          if (!match) return
          const [, id, from, len, full, validator] = match
          const start = Number(from),
            size = Number(len),
            total = Number(full)
          const info = await stat(path).catch(() => undefined)
          if (!info) return
          if (
            !Number.isSafeInteger(total) ||
            size !== info.size ||
            !size ||
            size > maxUnknown ||
            start + size > total
          )
            return rm(path, { force: true })
          saved.push({ id, path, start, size, total, validator, time: info.mtimeMs })
        }),
      )
    }
    for (const p of saved.sort((a, b) => a.time - b.time)) this.add(p)
    await this.trim(this.limitGB * GB)
  }

  // Serialize mutations so concurrent players cannot overcommit space, and
  // clearing also invalidates downloads that started before the button click.
  private enqueue(work: () => Promise<void>) {
    const next = this.pending.then(work)
    this.pending = next.catch(() => {
      this.warning = '缓存操作失败，请检查磁盘空间和目录权限。'
    })
    return next
  }

  async configure(value: unknown, clear = false) {
    if (!clear && !validLimit(value)) throw Error('请输入有效的非负整数（GB）')
    const purge = clear || value === 0
    if (purge) {
      clearTimeout(this.manifestTimer)
      this.generation++
      this.clearing++
    }
    await this.enqueue(async () => {
      if (!clear) {
        if (!purge) {
          const pinned = [...this.lru].reduce((n, p) => (this.protectedParts.has(p.id) ? n + p.size : n), 0)
          if (pinned > (value as number) * GB) throw Error('已固定的内容超过新上限，请先取消部分固定')
        }
        const tmp = join(this.dir, 'limit.tmp')
        await writeFile(tmp, JSON.stringify(value))
        await rename(tmp, join(this.dir, 'limit.json'))
        this.limitGB = value as number
      }
      if (purge) {
        this.manifests.clear()
        this.protect()
        await rm(join(this.dir, 'lists.json'), { force: true })
      }
      await this.trim(clear ? 0 : this.limitGB * GB)
      this.warning = ''
    })
      .catch((e) => {
        if (e.message?.includes('已固定')) {
          this.warning = ''
          throw e
        }
        throw Error(this.warning)
      })
      .finally(() => {
        if (purge) this.clearing--
      })
    return this.status()
  }

  private async store(
    id: string,
    start: number,
    total: number,
    data: Buffer,
    generation: number,
    validator?: string,
  ) {
    const size = data.length
    if (!size || generation !== this.generation || start + size > total) return
    await this.enqueue(async () => {
      const max = this.limitGB * GB
      if (size > max || generation !== this.generation) return
      for (const p of this.byUrl.get(id) || []) {
        if (p.total !== total || p.validator !== validator) await this.remove(p)
        else if (p.start <= start && p.start + p.size >= start + size) return
      }
      await this.trim(max - size)
      if (this.bytes + size > max) {
        this.warning = '缓存空间已被固定内容占满，请取消部分固定或调高上限。'
        return
      }
      const disk = await statfs(this.dir)
      if (disk.bavail * disk.bsize < size + GB / 2) {
        this.warning = '磁盘可用空间不足，已暂停写入缓存。'
        return
      }
      const path = join(
        this.dir,
        [id, start, size, total, ...(validator ? [validator] : []), 'bin'].join('.'),
      )
      const tmp = join(this.dir, 'write.tmp')
      try {
        await writeFile(tmp, data)
        await rename(tmp, path)
      } catch (error) {
        await rm(tmp, { force: true })
        throw error
      }
      this.add({ id, path, start, size, total, validator })
      this.warning = ''
    }).catch(() => {}) // A cache write must never break playback.
  }

  private async local(p: Part) {
    try {
      const bytes = await readFile(p.path)
      if (bytes.length !== p.size) throw Error()
      if (this.lru.delete(p)) {
        this.lru.add(p)
        const now = new Date()
        void utimes(p.path, now, now).catch(() => {})
      }
      return bytes
    } catch {
      await this.enqueue(async () => {
        if (this.lru.has(p)) await this.remove(p)
      }).catch(() => {})
    }
  }

  // Forward the first bytes immediately. Commit only whole blocks and a
  // verified final block. Unbounded chunked responses get a bounded buffer.
  private async *record(r: Response, id: string, start: number, total: number, end: number, gen: number) {
    const validator = identity(r)
    let chunks: Buffer[] = [],
      size = 0
    let enabled = true
    const capacity = total ? block : maxUnknown
    for await (const bytes of r.body!) {
      if (enabled && gen === this.generation) {
        let rest = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        while (rest.length) {
          const n = Math.min(capacity - size, rest.length)
          chunks.push(rest.subarray(0, n))
          rest = rest.subarray(n)
          size += n
          if (size === capacity) {
            if (!total) {
              enabled = false
              chunks = []
              break
            }
            await this.store(id, start, total, Buffer.concat(chunks), gen, validator)
            start += size
            size = 0
            chunks = []
          }
        }
      }
      yield bytes
    }
    if (enabled && gen === this.generation && size && (!total || start + size === end))
      await this.store(id, start, total || size, Buffer.concat(chunks), gen, validator)
  }

  private async invalidate(id: string, total: number) {
    await this.enqueue(async () => {
      for (const p of this.byUrl.get(id) || []) if (p.total === total) await this.remove(p)
    }).catch(() => {})
  }

  private async *replay(
    get: FetchMedia,
    url: string,
    signal: AbortSignal,
    id: string,
    pos: number,
    end: number,
    total: number,
    gen: number,
    validator?: string,
  ) {
    while (pos < end) {
      signal.throwIfAborted()
      let hit: Part | undefined,
        next = end
      for (const p of this.byUrl.get(id) || []) {
        if (p.total !== total || p.validator !== validator) continue
        if (p.start > pos) next = Math.min(next, p.start)
        else if (p.start + p.size > pos) {
          hit = p
          break
        }
      }
      const data = hit && (await this.local(hit))
      if (hit && data) {
        const last = Math.min(end, hit.start + hit.size)
        this.hits++
        traffic('cache', last - pos)
        yield data.subarray(pos - hit.start, last - hit.start)
        pos = last
        continue
      }
      // The player may seek into an uncached gap, or a block may have been
      // evicted during playback. Only ask for the missing interval.
      this.misses++
      const r = await get(url, signal, 'bytes=' + pos + '-' + (next - 1))
      const span = contentRange(r)
      const fullSize = r.status === 200 ? Number(r.headers.get('content-length')) : span?.total
      if ((fullSize && fullSize !== total) || (validator && validator !== identity(r))) {
        await r.body?.cancel()
        await this.invalidate(id, total)
        throw Error('视频源已更新，请重新播放')
      }
      if (r.status === 200) {
        // Some upstreams ignore Range. Slice their full response locally.
        let offset = 0
        for await (const bytes of this.record(r, id, 0, total, total, gen)) {
          const last = offset + bytes.length
          if (last > pos) yield bytes.subarray(Math.max(0, pos - offset), end - offset)
          offset = last
          if (offset >= end && end < total) return
        }
        if (offset < end) throw Error('视频数据不完整')
        return
      }
      if (!span || span.start !== pos || span.total !== total || span.end > next) {
        await r.body?.cancel()
        throw Error('视频分块范围不匹配')
      }
      for await (const bytes of this.record(r, id, pos, total, span.end, gen)) {
        pos += bytes.length
        if (pos > span.end) throw Error('视频分块超出范围')
        yield bytes
      }
      if (pos !== span.end) throw Error('视频数据不完整')
    }
  }

  wrap(get: FetchMedia): FetchMedia {
    return async (url, signal, range) => {
      const gen = this.generation
      await this.ready
      const id = digest(url)
      if (this.partial.has(id)) {
        const partial = await this.inProgress(id, range)
        if (partial) return partial
      }
      if (!this.limitGB || this.clearing) return get(url, signal, range)
      const part = this.byUrl.get(id)?.values().next().value
      if (part) {
        const total = part.total
        const match = range?.match(/^bytes=(\d*)-(\d*)$/)
        const start = match ? (match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]))) : 0
        const end = match?.[1] && match[2] ? Math.min(total, Number(match[2]) + 1) : total
        if (start < end && (!range || match)) {
          const headers = {
            'accept-ranges': 'bytes',
            'content-length': String(end - start),
            ...(range ? { 'content-range': 'bytes ' + start + '-' + (end - 1) + '/' + total } : {}),
          }
          return new Response(this.replay(get, url, signal, id, start, end, total, gen, part.validator), {
            status: range ? 206 : 200,
            headers,
          })
        }
      }
      this.misses++
      const r = await get(url, signal, range)
      const size = Number(r.headers.get('content-length'))
      const span = r.status === 200 ? { start: 0, end: size, total: size } : contentRange(r)
      if (
        !span ||
        r.headers.has('content-encoding') ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        (size && size !== span.end - span.start)
      )
        return r
      return new Response(this.record(r, id, span.start, span.total, span.end, gen), {
        status: r.status,
        headers: r.headers,
      })
    }
  }
}

function contentRange(r: Response) {
  const m = r.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/)
  if (r.status !== 206 || !m) return
  const start = Number(m[1]),
    end = Number(m[2]) + 1,
    total = Number(m[3])
  if (Number.isSafeInteger(total) && start < end && end <= total) return { start, end, total }
}
