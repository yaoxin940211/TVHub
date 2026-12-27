import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { Response } from 'undici'
import { ffmpeg } from '../../src/ffmpeg.ts'
import playback from '../fixtures/playback.json' with { type: 'json' }

export const origin = 'https://media.tvhub.test'
export function fixture(name: string) {
  return readFileSync(new URL('../fixtures/' + name, import.meta.url), 'utf8')
}

// Generate a silent, seekable test pattern and an HLS variant. Only open explicitly named files.
export function generateMedia() {
  const run = (...args: string[]) =>
    execFileSync(ffmpeg, ['-loglevel', 'error', '-nostdin', ...args], {
      timeout: 30000,
      windowsHide: true,
    })
  run(
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=12',
    '-t',
    String(playback.duration),
    '-c:v',
    'libx264',
    '-threads',
    '2',
    '-preset',
    'veryfast',
    '-crf',
    '32',
    '-pix_fmt',
    'yuv420p',
    '-g',
    String(playback.segmentSeconds * 12),
    '-sc_threshold',
    '0',
    '-movflags',
    '+faststart',
    'demo.mp4',
  )
  run(
    '-i',
    'demo.mp4',
    '-c',
    'copy',
    '-f',
    'hls',
    '-hls_time',
    String(playback.segmentSeconds),
    '-hls_list_size',
    '0',
    '-hls_segment_filename',
    'part%d.ts',
    'demo.m3u8',
  )
  const playlist = readFileSync('demo.m3u8', 'utf8')
  const parts = new Map(
    [...playlist.matchAll(/^part\d+\.ts/gm)].map(([file]) => ['/' + file, readFileSync(file)]),
  )
  const video = readFileSync('demo.mp4')
  const poster = readFileSync(new URL('../../public/assets/orbit.png', import.meta.url))
  return async (url: string, signal: AbortSignal, range?: string) => {
    signal.throwIfAborted()
    const target = new URL(url)
    const path = target.pathname
    if (target.origin !== origin || path === playback.failedPath) throw Error('模拟来源不可用')
    if (path === '/stores.json') return Response.json({ urls: [{ url: './store.json' }] })
    if (path === '/store.json')
      return Response.json({
        sites: [{ type: 1, name: '模拟片库', api: '/catalog' }],
        lives: [{ name: '多仓测试频道', url: '/channels.txt' }],
      })
    if (path === '/channels.txt')
      return Object.defineProperty(new Response('模拟频道,' + origin + '/demo.m3u8'), 'url', { value: url })
    if (path === playback.slowPath) await wait(playback.stallMs, undefined, { signal })
    const bytes =
      path === '/poster.png'
        ? poster
        : path.endsWith('.mp4')
          ? video
          : path.endsWith('.m3u8')
            ? Buffer.from(playlist)
            : parts.get(path)
    if (!bytes) throw Error('没有匹配的本地素材')
    const headers: Record<string, string> = { 'accept-ranges': 'bytes', etag: '"demo-v1"' }
    const match = range?.match(/^bytes=(\d*)-(\d*)$/)
    const start = match ? (match[1] ? Number(match[1]) : Math.max(0, bytes.length - Number(match[2]))) : 0
    const end = match?.[1] && match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1
    if (start > end) throw Error('请求范围无效')
    if (match) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + bytes.length
    headers['content-length'] = String(end - start + 1)
    return Object.defineProperty(
      new Response(bytes.subarray(start, end + 1), { status: match ? 206 : 200, headers }),
      'url',
      { value: url },
    )
  }
}
