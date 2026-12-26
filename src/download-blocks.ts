import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Response } from 'undici'

export const digest = (url: string) => createHash('sha256').update(url).digest('hex')

// Only complete blocks from a running download may be served until that job is removed.
export class DownloadBlocks {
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
  async read(id: string, range?: string) {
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
}
