import { createDecipheriv, createSecretKey, type KeyObject } from 'node:crypto'
import type { FetchMedia } from './download-media.ts'
import { checkUrl, readBytes } from './network.ts'

// Only full-segment AES-128 with an ordinary identity key supplied by the playlist.
export type HlsKey = { url: string; iv?: string; pending?: Promise<KeyObject> }
export function identityKey(line: string, base: string): HlsKey | undefined {
  if (line === '#EXT-X-KEY:METHOD=NONE') return
  if (line.endsWith(',')) throw Error('无效的 HLS 属性')
  const attrs = new Map<string, string>()
  const attribute = /([A-Z0-9-]+)=("[^"]*"|[^",]+)(?:,|$)/y
  attribute.lastIndex = '#EXT-X-KEY:'.length
  while (attribute.lastIndex < line.length) {
    const match = attribute.exec(line)
    if (!match || attrs.has(match[1])) throw Error('无效的 HLS 属性')
    attrs.set(match[1], match[2])
  }
  const uri = attrs.get('URI')?.match(/^"(.+)"$/)?.[1]
  const iv = attrs.get('IV')
  if (
    attrs.get('METHOD') !== 'AES-128' ||
    (attrs.get('KEYFORMAT') ?? '"identity"') !== '"identity"' ||
    (attrs.get('KEYFORMATVERSIONS') ?? '"1"') !== '"1"' ||
    !uri ||
    (iv !== undefined && !/^0[xX][0-9a-fA-F]{1,32}$/.test(iv))
  )
    throw Error('不支持此 HLS 加密方式或受保护的视频')
  return { url: checkUrl(uri, base), iv: iv?.slice(2).padStart(32, '0') }
}

async function loadKey(key: HlsKey, get: FetchMedia, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(12000)
  const r = await get(key.url, signal ? AbortSignal.any([signal, timeout]) : timeout)
  const raw = await readBytes(r, 16)
  try {
    if (raw.length !== 16) throw Error('HLS 密钥格式错误')
    return createSecretKey(raw)
  } finally {
    raw.fill(0)
  }
}

// Share only within a declaration. Playback ranges can be cancelled independently,
// whereas all workers in one download share the same cancellation signal.
export async function segmentDecoder(key: HlsKey, iv: string, get: FetchMedia, signal?: AbortSignal) {
  key.pending ??= loadKey(key, get, signal).catch(() => {
    key.pending = undefined
    throw Error('HLS 密钥不可用')
  })
  return createDecipheriv('aes-128-cbc', await key.pending, Buffer.from(iv, 'hex'))
}
