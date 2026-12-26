import { spawn } from 'node:child_process'
import { ffprobe } from './ffmpeg.ts'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { lstatSync, mkdirSync } from 'node:fs'
import { statfs } from 'node:fs/promises'

export const reservedSpace = 512 * 1024 * 1024
export async function requireSpace(path: string, amount: number) {
  const s = await statfs(path)
  if (s.bsize * s.bavail < amount + reservedSpace) throw Error('磁盘空间不足，需预留成片空间及 512 MB 余量')
}
export function safeName(value: string, length = 90) {
  let s = value
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, length)
    .replace(/[. ]+$/, '')
  if (/^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)(?:\.|$)/i.test(s)) s = '_' + s
  return s || '未命名'
}

export function subfolder(value: unknown) {
  if (value === '') return ''
  if (typeof value !== 'string' || value.length > 72 || isAbsolute(value))
    throw Error('请输入保存根目录内的子目录')
  const parts = value.split(/[\\/]/)
  if (parts.some((x) => !x || safeName(x) !== x)) throw Error('子目录含有不允许的字符')
  return parts.join(sep)
}
export type FileInfo = { name: string; category: string; year: string; episode: string; label: string }
function seasonOf(name: string) {
  const digit = Number(name.match(/(?:第\s*|\bS|Season\s*)(\d{1,2})(?:季|\b)/i)?.[1])
  if (digit) return digit
  const cn = name.match(/第([一二三四五六七八九十两]+)季/)?.[1]
  if (!cn) return 1
  const number = (n: string) => Math.max(0, '零一二三四五六七八九'.indexOf(n.replace('两', '二')))
  const [a, b] = cn.split('十')
  return b === undefined ? number(a) || 1 : (number(a) || 1) * 10 + number(b)
}
export function libraryPath(info: FileInfo, id: string, folder: string) {
  const name = safeName(info.name, 58)
  const show = name + (/^\d{4}$/.test(info.year) ? ' (' + info.year + ')' : '')
  const season = seasonOf(name)
  const number = String(season).padStart(2, '0')
  const episode = info.episode.match(/^n(\d+)$/)?.[1]
  const lead =
    info.category === '电影'
      ? ''
      : episode
        ? ' S' + number + 'E' + episode.padStart(2, '0')
        : ' ' + safeName(info.label, 28)
  const prefix = join(folder, safeName(info.category || '其他', 12), show)
  const dir = info.category === '电影' ? prefix : join(prefix, 'Season ' + number)
  return join(dir, show + lead + ' [' + id.slice(0, 8) + '].mp4')
}
export function within(root: string, name: string) {
  const path = resolve(root, name),
    rel = relative(root, path)
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw Error('下载路径无效')
  return path
}
// A local request can select only a relative child of a configured root.
// Reject junctions on the way to a new file or a partial directory.
export function ensureDir(root: string, folder: string) {
  let path = root
  for (const part of relative(root, within(root, folder)).split(sep)) {
    path = join(path, part)
    try {
      mkdirSync(path)
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e
    }
    const item = lstatSync(path)
    if (!item.isDirectory() || item.isSymbolicLink()) throw Error('下载目录必须是普通文件夹')
  }
  return path
}
export type Verification = { duration: number; height: number; audio: boolean; codec: string }
export async function verifyVideo(
  file: string,
  expected: number,
  signal: AbortSignal,
): Promise<Verification> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffprobe,
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-f',
        'mov',
        '-show_entries',
        'format=duration:stream=codec_type,codec_name,height',
        '-of',
        'json',
        file,
      ],
      { windowsHide: true, timeout: 25000, signal, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let text = ''
    child.stdout.on('data', (chunk) => {
      if (text.length < 128 * 1024) text += chunk
    })
    child.stderr.resume()
    child.once('error', () => reject(Error('无法启动 FFprobe 验证成片')))
    child.once('close', (code) => {
      try {
        const data = JSON.parse(text)
        const video = data.streams?.find((s: { codec_type: string }) => s.codec_type === 'video')
        const duration = Number(data.format?.duration)
        if (code !== 0 || !video?.height || !Number.isFinite(duration) || duration <= 0) throw Error()
        if (expected && Math.abs(duration - expected) > Math.max(8, expected * 0.05))
          return reject(Error('成片时长与清单不符，已保留分片'))
        resolve({
          duration,
          height: video.height,
          codec: video.codec_name,
          audio: data.streams.some((s: { codec_type: string }) => s.codec_type === 'audio'),
        })
      } catch {
        reject(Error('成片校验失败，未检测到有效视频轨道或时长'))
      }
    })
  })
}
