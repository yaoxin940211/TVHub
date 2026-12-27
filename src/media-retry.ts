import type { Response } from 'undici'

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

// 连接池各自限流，只共享短期的出口选择，不存储带签名的链接或响应。
export function createMediaRetry(firstTimeout = 3500, now = Date.now) {
  const preferred = new Map<string, number>()
  function remember(origin: string, fallback: boolean) {
    preferred.delete(origin)
    if (!fallback) return
    if (preferred.size >= 512) preferred.delete(preferred.keys().next().value!)
    preferred.set(origin, now() + 300000)
  }
  return function wrap(primary: RemoteGet, fallback: RemoteGet): RemoteGet {
    return async (url, signal, range) => {
      signal.throwIfAborted()
      const origin = new URL(url).origin
      const useFallback = (preferred.get(origin) ?? 0) > now()
      const first = useFallback ? fallback : primary
      const second = useFallback ? primary : fallback
      // 只限制首选出口等待响应头的时间，不能中断已开始传输的视频。
      const timeout = new AbortController()
      const timer = setTimeout(() => timeout.abort(), firstTimeout)
      try {
        const r = await first(url, AbortSignal.any([signal, timeout.signal]), range)
        if (!blocked(r)) return r
        await r.body?.cancel()
      } catch (error) {
        signal.throwIfAborted()
        if (!timeout.signal.aborted && !retryable(error)) throw error
      } finally {
        clearTimeout(timer)
      }

      signal.throwIfAborted()
      // 从原地址重走已校验的跳转链，避免复用绑定了前一个出口 IP 的临时链接。
      const r = await second(url, signal, range)
      if (blocked(r)) {
        await r.body?.cancel()
        throw Error('视频地址返回网页或 JSON')
      }
      remember(origin, !useFallback)
      if (r.url) remember(new URL(r.url).origin, !useFallback)
      return r
    }
  }
}
