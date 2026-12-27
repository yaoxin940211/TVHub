import type { Response } from 'undici'
import { beginAttempt } from './egress.ts'
import type { Exit } from './shared/egress.ts'

export type RemoteGet = (url: string, signal: AbortSignal, range?: string) => Promise<Response>

export class RemoteHttpError extends Error {
  readonly status: number
  constructor(status: number) {
    super('HTTP ' + status)
    this.status = status
  }
}

function retryable(error: unknown) {
  if (error instanceof RemoteHttpError) return [403, 408, 451].includes(error.status) || error.status >= 500
  // 仅重试连接故障，保留 DNS 地址过滤、证书校验、重定向及端口耗尽错误。
  const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined
  return /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR_(CONNECT_TIMEOUT|HEADERS_TIMEOUT|SOCKET))$/.test(
    cause?.code ?? '',
  )
}

function blocked(response: Response) {
  return /^(text\/html|application\/json)\b/i.test(response.headers.get('content-type') ?? '')
}

function failure(error: unknown) {
  if (error instanceof RemoteHttpError) return 'HTTP ' + error.status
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

// 连接池各自限流，只共享短期的出口选择，不存储带签名的链接或响应。
export function createMediaRetry(firstTimeout = 3500, now = Date.now) {
  const preferred = new Map<string, { until: number; reason: string }>()
  function remember(origin: string, fallback: boolean, reason: string) {
    preferred.delete(origin)
    if (!fallback) return
    if (preferred.size >= 512) preferred.delete(preferred.keys().next().value!)
    preferred.set(origin, { until: now() + 300000, reason })
  }
  return function wrap(primary: RemoteGet, fallback: RemoteGet): RemoteGet {
    return async (url, signal, range) => {
      signal.throwIfAborted()
      const origin = new URL(url).origin
      const memo = preferred.get(origin)
      const useFallback = !!memo && memo.until > now()
      const first: Exit = useFallback ? 'fallback' : 'primary'
      const second: Exit = useFallback ? 'primary' : 'fallback'
      const send = async (route: Exit, reason: string, request: AbortSignal) => {
        const attempt = beginAttempt(route, reason)
        const get = route === 'primary' ? primary : fallback
        const call = () => get(url, request, range)
        try {
          const r = await (attempt ? attempt.run(call) : call())
          attempt?.finish(blocked(r) ? '返回网页或 JSON' : '')
          return r
        } catch (e) {
          attempt?.finish(signal.aborted ? '已取消' : request.aborted ? '响应头超时' : failure(e))
          throw e
        }
      }
      let cause = '返回网页或 JSON'
      // 只限制首选出口等待响应头的时间，不能中断已开始传输的视频。
      const timeout = new AbortController()
      const timer = setTimeout(() => timeout.abort(), firstTimeout)
      try {
        const r = await send(
          first,
          useFallback ? '沿用备用 · ' + memo.reason : '首选出口',
          AbortSignal.any([signal, timeout.signal]),
        )
        if (!blocked(r)) return r
        await r.body?.cancel()
      } catch (error) {
        signal.throwIfAborted()
        if (!timeout.signal.aborted && !retryable(error)) throw error
        cause = timeout.signal.aborted ? '响应头超时' : failure(error)
      } finally {
        clearTimeout(timer)
      }

      signal.throwIfAborted()
      // 从原地址重走已校验的跳转链，避免复用绑定了前一个出口 IP 的临时链接。
      const r = await send(second, (useFallback ? '切换至首选 · ' : '切换至备用 · ') + cause, signal)
      if (blocked(r)) {
        await r.body?.cancel()
        throw Error('视频地址返回网页或 JSON')
      }
      remember(origin, !useFallback, cause)
      if (r.url) remember(new URL(r.url).origin, !useFallback, cause)
      return r
    }
  }
}
