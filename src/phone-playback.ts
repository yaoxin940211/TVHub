import type { Request, Response } from 'express'
import { randomBytes } from 'node:crypto'

export type PlaybackReport = (req: Request, path: string | undefined, session: string, stop: boolean) => void
const grace = 10 * 60_000

// 同一成片可以有多张下载凭据、多个播放器和多个并发 Range 请求。
export class PhonePlayback {
  private readonly id = randomBytes(12).toString('hex')
  private readonly sessions = new Map<string, number>()
  private readers = 0
  private readonly now: () => number
  constructor(now: () => number) {
    this.now = now
  }
  path(original: string) {
    return original.replace(/\.(mp4|m3u8)$/, '.p' + this.id + '.mp4')
  }
  private prune() {
    const now = this.now()
    for (const [key, until] of this.sessions) if (until <= now) this.sessions.delete(key)
  }
  busy() {
    if (this.readers > 0) return true
    this.prune()
    return this.sessions.size > 0
  }
  private client(req: Request, session?: string) {
    return req.socket.remoteAddress + '/' + (session || 'raw/' + (req.get('User-Agent') || '').slice(0, 200))
  }
  private renew(key: string) {
    if (this.sessions.size >= 256) this.prune()
    if (this.sessions.size < 256 || this.sessions.has(key)) this.sessions.set(key, this.now() + grace)
  }
  open(req: Request, res: Response) {
    if (req.method === 'HEAD') return
    this.readers++
    // 不会上报进度的播放器可能先读完一段，稍后才请求下一段。
    // WebKit 可能用独立的媒体进程读取视频，User-Agent 与页面上报不同。
    const id = req.query.play
    const session =
      res.locals.playbackSession ||
      (typeof id === 'string' && /^[0-9a-f]{16}$/.test(id) ? 'web/' + id : undefined)
    const client = this.client(req, session)
    const known = this.sessions.has(client)
    this.renew(client)
    res.once('close', () => {
      this.readers--
      if (res.statusCode < 400 && this.sessions.has(client)) this.renew(client)
      if (res.statusCode >= 400 && !known) this.sessions.delete(client)
    })
  }
  report(req: Request, session: string, stop: boolean, matches: boolean) {
    const key = this.client(req, session)
    if (!matches && !this.sessions.has(key)) return
    if (session.startsWith('emby/')) this.sessions.delete(this.client(req))
    if (stop) this.sessions.delete(key)
    else this.renew(key)
  }
}
