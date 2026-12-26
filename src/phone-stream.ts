import type { Request, Response } from 'express'
import { pipeline } from 'node:stream/promises'
import { bandwidth } from './bandwidth.ts'
import type { FetchMedia } from './download-media.ts'
import { bytes } from './runtime.ts'

// WebKit may prefer a lossy ASCII fallback over filename*. Give it only the UTF-8
// parameter. The same name is also supplied by the page's download attribute.
export function phoneAttachment(name: string) {
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  )
  return "attachment; filename*=UTF-8''" + encoded
}

function validRange(range: string | undefined, value: string | null) {
  const requested = range?.match(/^bytes=(\d*)-(\d*)$/)
  const actual = value?.match(/^bytes (\d+)-(\d+)\/(\d+)$/)
  if (!requested || !actual) return false
  const [from, to, total] = actual.slice(1).map(Number)
  const start = requested[1] ? Number(requested[1]) : Math.max(0, total - Number(requested[2]))
  const end = requested[1] && requested[2] ? Math.min(total - 1, Number(requested[2])) : total - 1
  return Number.isSafeInteger(total) && from === start && to === end && from <= to && to < total
}

// Validate the initial box before sending a download attachment. Stream subsequent chunks
// with backpressure, without staging a second copy or consuming the player's connection pool.
export async function streamPhoneMp4(
  req: Request,
  res: Response,
  url: string,
  name: string,
  get: FetchMedia,
  job: string,
) {
  const range = req.get('Range')
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) {
    res.sendStatus(416)
    return
  }
  const abort = new AbortController()
  res.once('close', () => abort.abort())
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(4 * 60 * 60_000)])
  try {
    await bandwidth.run(
      url,
      signal,
      async () => {
        const watch = () => setTimeout(() => abort.abort(), 30000).unref()
        let timer = watch()
        try {
          const upstream = await get(url, signal, range)
          const { status, headers, body } = upstream
          if (
            !body ||
            ![200, 206].includes(status) ||
            /text\/|json|mpegurl|html/i.test(headers.get('content-type') || '') ||
            (status === 206 &&
              (!validRange(range, headers.get('content-range')) || headers.has('content-encoding')))
          ) {
            await body?.cancel()
            throw Error('无效的视频响应')
          }
          const reader = body.getReader()
          try {
            const initial: Uint8Array[] = []
            if (req.method !== 'HEAD' && status === 200) {
              let size = 0
              while (size < 8) {
                const part = await reader.read()
                if (part.done) throw Error('视频不完整')
                size += part.value.byteLength
                initial.push(part.value)
              }
              const box = Buffer.concat(initial, 8).toString('ascii', 4)
              if (!['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(box)) throw Error('无效的 MP4')
            }
            clearTimeout(timer)
            res.status(status).set('Content-Disposition', phoneAttachment(name)).type('video/mp4')
            for (const field of ['accept-ranges', 'content-length', 'content-range']) {
              if (field === 'content-length' && headers.has('content-encoding')) continue
              if (field === 'content-range' && status !== 206) continue
              const value = headers.get(field)
              if (value) res.set(field, value)
            }
            if (req.method === 'HEAD') {
              res.end()
              return
            }
            async function* chunks() {
              for (;;) {
                let chunk = initial.shift()
                if (!chunk) {
                  timer = watch()
                  const next = await reader.read()
                  clearTimeout(timer)
                  if (next.done) break
                  chunk = next.value as Uint8Array
                }
                bytes('download', chunk.byteLength)
                await bandwidth.pace(job, chunk.byteLength, signal)
                yield chunk
              }
            }
            await pipeline(chunks(), res, { signal })
          } finally {
            await reader.cancel().catch(() => {})
          }
        } finally {
          clearTimeout(timer)
        }
      },
      job,
    )
  } catch (error) {
    if (res.headersSent || res.destroyed) res.destroy()
    else if (range && error instanceof Error && error.message === 'HTTP 416') res.sendStatus(416)
    else res.status(502).send('此线路暂时无法下载，请更换线路')
  }
}
