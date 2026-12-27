import type { Response } from 'undici'
import { beginAttempt, routeEvidence } from './egress.ts'
import type { MediaExit } from './shared/egress.ts'
import { regionPage } from './region.ts'

export type RemoteGet = (url: string, signal: AbortSignal, range?: string) => Promise<Response>

export class RemoteHttpError extends Error {
  readonly status: number
  readonly restricted: boolean
  constructor(status: number, restricted = false) {
    super('HTTP ' + status + (restricted ? ' · 地区限制' : ''))
    this.status = status
    this.restricted = restricted
  }
}

function retryable(error: unknown) {
  if (error instanceof RemoteHttpError)
    return error.restricted || [403, 408, 451].includes(error.status) || error.status >= 500
  // 仅重试连接故障，保留 DNS 地址过滤、证书校验、重定向及端口耗尽错误。
  const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined
  return /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR_(CONNECT_TIMEOUT|HEADERS_TIMEOUT|SOCKET))$/.test(
    cause?.code ?? '',
  )
}

function blocked(response: Response) {
  return /^(text\/html|application\/json)\b/i.test(response.headers.get('content-type') ?? '')
}

async function inspectBlock(response: Response, signal: AbortSignal) {
  if (await regionPage(response)) throw new RemoteHttpError(response.status, true)
  signal.throwIfAborted()
}

function failure(error: unknown) {
  if (error instanceof RemoteHttpError) return error.message
  const code = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined)?.code : ''
  if (code && retryable(error)) return code
  return '请求失败'
}

export function singleExit(get: RemoteGet): RemoteGet {
  return async (url, signal, range) => {
    const attempt = beginAttempt('default', '未启用双出口')
    if (!attempt) return get(url, signal, range)
    try {
      const r = await attempt.run(() => get(url, signal, range))
      attempt.finish()
      return r
    } catch (e) {
      attempt.finish(signal.aborted ? '已取消' : failure(e))
      throw e
    }
  }
}

// 除已确认的地区限制外，点播仍先直连。保留慢请求，采用先收到的可用响应。
export function directFirst(primary: RemoteGet, fallback: RemoteGet, delay = 5000): RemoteGet {
  return async (url, signal, range) => {
    signal.throwIfAborted()
    const evidence = routeEvidence(url)
    const firstRoute = evidence?.preferred ?? 'primary'
    const secondRoute = firstRoute === 'primary' ? 'fallback' : 'primary'
    const initial = new AbortController()
    const alternate = new AbortController()
    const send = async (route: MediaExit, reason: string, control: AbortController) => {
      const get = route === 'primary' ? primary : fallback
      const request = AbortSignal.any([signal, control.signal])
      const attempt = beginAttempt(route, reason)
      const call = () => get(url, request, range)
      try {
        const response = await (attempt ? attempt.run(call) : call())
        if (request.aborted) {
          await response.body?.cancel()
          request.throwIfAborted()
        }
        if (blocked(response)) {
          await inspectBlock(response, request)
          attempt?.finish('返回网页或 JSON')
          return { control, error: Error('视频地址返回网页或 JSON'), retry: '返回网页或 JSON' }
        }
        attempt?.finish('', () => evidence?.received(route, request))
        return { control, response }
      } catch (error) {
        if (!request.aborted && error instanceof RemoteHttpError && error.restricted) evidence?.deny(route)
        attempt?.finish(request.aborted ? '已取消' : failure(error))
        return { control, error, retry: retryable(error) ? failure(error) : '' }
      }
    }
    const first = send(firstRoute, evidence?.preferred ? '域名记忆 · 地区限制' : '首选出口', initial)
    let timer: ReturnType<typeof setTimeout> | undefined
    const slow = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), delay)
    })
    const early = await Promise.race([first, slow])
    clearTimeout(timer)
    signal.throwIfAborted()
    if (early?.response) return early.response
    if (early && !early.retry) throw early.error

    const reason = early
      ? (secondRoute === 'fallback' ? '切换至备用 · ' : '切换至首选 · ') + early.retry
      : secondRoute === 'fallback'
        ? '并行备用 · 直连响应慢'
        : '并行直连 · 代理响应慢'
    const second = send(secondRoute, reason, alternate)
    let result = early ? await second : await Promise.race([first, second])
    if (!early && !result.response) {
      signal.throwIfAborted()
      if (result.control === initial && !result.retry) {
        alternate.abort()
        throw result.error
      }
      result = await (result.control === initial ? second : first)
    }
    signal.throwIfAborted()
    if (!result.response) throw result.error
    // 只取消未采用的出口。返回的响应体仍跟随原客户端的取消信号。
    if (result.control === initial) alternate.abort()
    else initial.abort()
    return result.response
  }
}

// 连接池各自限流，只共享短期的出口选择，不存储带签名的链接或响应。
export function createMediaRetry(firstTimeout = 3500, now = Date.now) {
  const preferred = new Map<string, { until: number; reason: string }>()
  function remember(origin: string, fallback: boolean, reason: string) {
    preferred.delete(origin)
    if (!fallback) return
    if (preferred.size >= 512) preferred.delete(preferred.keys().next().value!)
    preferred.set(origin, { until: now() + 300000, reason })
  }
  return function wrap(primary: RemoteGet, fallback: RemoteGet, directOnly = false): RemoteGet {
    return async (url, signal, range) => {
      signal.throwIfAborted()
      const origin = new URL(url).origin
      const evidence = routeEvidence(url)
      const memo = directOnly ? undefined : preferred.get(origin)
      const useFallback =
        !directOnly && evidence?.preferred ? evidence.preferred === 'fallback' : !!memo && memo.until > now()
      const first: MediaExit = useFallback ? 'fallback' : 'primary'
      const second: MediaExit = useFallback ? 'primary' : 'fallback'
      const send = async (route: MediaExit, reason: string, request: AbortSignal) => {
        const attempt = beginAttempt(route, reason)
        const get = route === 'primary' ? primary : fallback
        const call = () => get(url, request, range)
        try {
          const r = await (attempt ? attempt.run(call) : call())
          if (blocked(r)) {
            await inspectBlock(r, request)
            attempt?.finish('返回网页或 JSON')
          } else attempt?.finish('', () => evidence?.received(route, request))
          return r
        } catch (e) {
          if (!request.aborted && e instanceof RemoteHttpError && e.restricted) {
            if (!directOnly) preferred.delete(origin)
            evidence?.deny(route)
          }
          attempt?.finish(signal.aborted ? '已取消' : request.aborted ? '响应头超时' : failure(e))
          throw e
        }
      }
      let cause = '返回网页或 JSON'
      let restricted = false
      // 只限制首选出口等待响应头的时间，不能中断已开始传输的视频。
      const timeout = new AbortController()
      const timer = setTimeout(() => timeout.abort(), firstTimeout)
      try {
        const r = await send(
          first,
          directOnly
            ? '国内线路检测 · 仅直连'
            : evidence?.preferred
              ? '域名记忆 · 地区限制'
              : useFallback && memo
                ? '沿用备用 · ' + memo.reason
                : '首选出口',
          AbortSignal.any([signal, timeout.signal]),
        )
        if (!blocked(r)) return r
        if (directOnly) throw Error('视频地址返回网页或 JSON')
      } catch (error) {
        signal.throwIfAborted()
        if (directOnly) throw error
        if (!timeout.signal.aborted && !retryable(error)) throw error
        restricted = error instanceof RemoteHttpError && error.restricted
        cause = timeout.signal.aborted ? '响应头超时' : failure(error)
      } finally {
        clearTimeout(timer)
      }

      signal.throwIfAborted()
      // 从原地址重走已校验的跳转链，避免复用绑定了前一个出口 IP 的临时链接。
      const r = await send(second, (useFallback ? '切换至首选 · ' : '切换至备用 · ') + cause, signal)
      if (blocked(r)) {
        throw Error('视频地址返回网页或 JSON')
      }
      // 地区限制只在实际收到数据后记忆，不能用响应头写入短期偏好。
      if (restricted) return r
      remember(origin, !useFallback, cause)
      if (r.url) remember(new URL(r.url).origin, !useFallback, cause)
      return r
    }
  }
}
