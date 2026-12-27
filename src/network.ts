import { lookup, type LookupAddress } from 'node:dns'
import { isIP, isIPv4 } from 'node:net'
import { Agent, fetch } from 'undici'
import ipaddr from 'ipaddr.js'
import {
  fixedDispatcher,
  mediaPorts,
  outboundConnect,
  outboundPorts,
  type PortRange,
} from './outbound-ports.ts'
import { createMediaRetry, directFirst, singleExit, RemoteHttpError, type RemoteGet } from './media-retry.ts'
import { outsideMedia } from './egress.ts'
import { regionPage } from './region.ts'
import { httpUrl } from './parse.ts'

export function createIpBlocklist(extra = '') {
  const ips = new Set(['139.213.240.6'])
  for (const value of extra.split(',')) {
    const ip = value.trim()
    if (!ip) continue
    if (!isIP(ip) || ip.includes('%')) throw Error('TVHUB_BLOCKED_IPS 仅支持用逗号分隔的 IP 地址')
    ips.add(ipaddr.process(ip).toString())
  }
  return ips
}

const blockedIps = createIpBlocklist(process.env.TVHUB_BLOCKED_IPS)
// 与 httpUrl 入库时的 URL 规范化一致，包括 IPv4 映射地址。
export const blockedHosts: ReadonlySet<string> = new Set(
  [...blockedIps].flatMap((ip) =>
    isIPv4(ip)
      ? [ip, new URL('http://[::ffff:' + ip + ']').hostname]
      : [new URL('http://[' + ip + ']').hostname],
  ),
)
export function publicIp(ip: string) {
  const address = ipaddr.process(ip)
  return address.range() === 'unicast' && !blockedIps.has(address.toString())
}
export function checkUrl(input: string, base?: string) {
  const url = httpUrl(input, base)
  if (!url) throw Error('无效的 HTTP 地址')
  const { hostname } = new URL(url)
  if (blockedHosts.has(hostname)) throw Error('目标地址已被 IP 黑名单屏蔽')
  const host = hostname.replace(/^\[|\]$/g, '')
  if (/^(?:.*\.)?localhost\.?$/i.test(host) || (ipaddr.isValid(host) && !publicIp(host)))
    throw Error('仅支持公网来源')
  return url
}
// Only trust synthetic DNS answers behind an explicitly configured local tunnel.
// Literal IP URLs still go through checkUrl, and TLS verifies the original hostname.
export function allowedDnsAddress(ip: string, trustFakeIp: boolean) {
  return publicIp(ip) || (trustFakeIp && ip.startsWith('198.18.') && !blockedIps.has(ip))
}
type Answer = { type: number; data: string; TTL: number }
export function publicAnswers(records: Answer[]) {
  return records.filter((r) => r.type === 1 && isIPv4(r.data) && publicIp(r.data))
}
// Optional recovery for synthetic DNS answers with no functioning tunnel.
// Keep the original hostname for TLS. Only the DNS query goes to the resolver.
const dnsCache = new Map<string, { until: number; result: Promise<LookupAddress[]> }>()
async function resolvePublic(host: string): Promise<LookupAddress[]> {
  if (!host.includes('.') || /\.(local|lan|internal|localhost|home|corp|arpa|intranet)\.?$/i.test(host))
    return []
  const cached = dnsCache.get(host)
  if (cached && cached.until > Date.now()) return cached.result
  const result = (async () => {
    const r = await outsideMedia(() =>
      fetch('https://223.5.5.5/resolve?type=A&name=' + encodeURIComponent(host), {
        dispatcher: fixedDispatcher,
        signal: AbortSignal.timeout(3000),
        redirect: 'error',
      }),
    )
    if (!r.ok) {
      await r.body?.cancel()
      throw Error('域名解析失败')
    }
    const data = JSON.parse((await readBytes(r, 65536)).toString())
    const answers = publicAnswers(data.Answer || [])
    if (!answers.length) throw Error('无公网地址')
    const ttl = Math.min(120, ...answers.map((a) => a.TTL || 0))
    const entry = dnsCache.get(host)
    if (entry) entry.until = Date.now() + ttl * 1000
    return answers.map((a) => ({ address: a.data, family: 4 }))
  })()
  if (dnsCache.size >= 512) dnsCache.delete(dnsCache.keys().next().value!)
  dnsCache.set(host, { until: Date.now() + 3000, result })
  return result
}
function createDispatcher(trustFakeIp: boolean, connections: number, ports?: PortRange, timeout = 6500) {
  return new Agent({
    connections,
    connect: outboundConnect(ports, {
      timeout,
      lookup(host, options, cb) {
        const backup = process.env.TVHUB_FAKE_IP_DNS === 'alidns'
        const finish = (rows: LookupAddress[]) => {
          const valid = rows.filter(
            (a) =>
              allowedDnsAddress(a.address, trustFakeIp) &&
              (!Number(options.family) || a.family === options.family),
          )
          if (!valid.length) return cb(new Error('无公网地址'), '', 4)
          if (options.all) cb(null, valid)
          else cb(null, valid[0].address, valid[0].family)
        }
        let settled = false
        const recover = () => {
          settled = true
          void resolvePublic(host).then(finish, (error) => cb(error, '', 4))
        }
        // Windows can take longer to return EAI_AGAIN than the connect timeout.
        const timer = backup ? setTimeout(recover, 1500).unref() : undefined
        lookup(host, { all: true, verbatim: false }, (err, addresses) => {
          if (settled) return
          clearTimeout(timer)
          if (err) return backup && err.code === 'EAI_AGAIN' ? recover() : cb(err, '', 4)
          if (backup && addresses.length && addresses.every((a) => a.address.startsWith('198.18.'))) recover()
          else finish(addresses)
        })
      },
    }),
  })
}
let offlineSource: RemoteGet | undefined
export function useOfflineSource(source: RemoteGet) {
  if (process.env.TVHUB_OFFLINE !== '1') throw Error('模拟数据仅用于离线模式')
  offlineSource = source
}
function route(connections: number, ports?: PortRange, timeout?: number, media = false): RemoteGet {
  const dispatcher = createDispatcher(false, connections, ports, timeout)
  const tunnel =
    process.env.TVHUB_TRUST_FAKE_IP === '1' ? createDispatcher(true, connections, ports, timeout) : undefined
  return async (url, signal, range) => {
    for (let i = 0; i < 5; i++) {
      const target = new URL(url)
      const response = await fetch(url, {
        dispatcher: tunnel && target.protocol === 'https:' && !target.port ? tunnel : dispatcher,
        signal,
        redirect: 'manual',
        headers: { 'User-Agent': 'Mozilla/5.0 TVHub/1.0', ...(range ? { range } : {}) },
      })
      if (response.ok && response.body) return response
      if (media && [403, 404, 451].includes(response.status)) {
        const restricted = await regionPage(response)
        signal.throwIfAborted()
        throw new RemoteHttpError(response.status, restricted)
      }
      await response.body?.cancel()
      const next = response.headers.get('location')
      if (response.status >= 300 && response.status < 400 && next) url = checkUrl(next, url)
      else throw new RemoteHttpError(response.status)
    }
    throw Error('重定向过多')
  }
}
function checked(get: RemoteGet): RemoteGet {
  return async (input, signal, range) => {
    const url = checkUrl(input)
    if (process.env.TVHUB_OFFLINE === '1') {
      if (!offlineSource) throw Error('离线模式已禁用外部请求')
      return offlineSource(url, signal, range)
    }
    return get(url, signal, range)
  }
}

const retryMedia = createMediaRetry()
export function remotePool(connections: number, mode?: 'vod' | 'direct-check') {
  const connect = (ports?: PortRange) => route(connections, ports, mode === 'vod' ? 12000 : undefined, true)
  if (!mediaPorts) return checked(singleExit(connect(outboundPorts)))
  const primary = connect(mediaPorts.primary)
  const fallback = connect(mediaPorts.fallback)
  return checked(
    mode === 'vod' ? directFirst(primary, fallback) : retryMedia(primary, fallback, mode === 'direct-check'),
  )
}
// 订阅、采集和海报不随播放切换出口。
const general = route(6, outboundPorts)
export const openRemote = checked(general)
export const openMedia = mediaPorts ? remotePool(6) : checked(singleExit(general))
export async function readBytes(r: Awaited<ReturnType<typeof openRemote>>, limit: number, truncate = false) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const data of r.body!) {
    chunks.push(Buffer.from(data))
    size += data.byteLength
    if (size > limit) {
      if (!truncate) throw Error('响应过大')
      break
    }
  }
  return Buffer.concat(chunks).subarray(0, limit)
}
export function reason(err: any) {
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return '请求超时'
  return String(err.cause?.code || err.cause?.message || err.message || err).slice(0, 130)
}
