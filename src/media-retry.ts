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

// 点播每次都先直连。直连慢时让备用并行等响应头，不能因为备用失败而丢掉直连。
export function directFirst(primary: RemoteGet, fallback: RemoteGet, delay = 5000): RemoteGet {
  return async (url, signal, range) => {
    signal.throwIfAborted()
    const direct = new AbortController()
    const backup = new AbortController()
    const send = async (route: Exit, reason: string, control: AbortController, get: RemoteGet) => {
      const request = AbortSignal.any([signal, control.signal])
      const attempt = beginAttempt(route, reason)
      const call = () => get(url, request, range)
      try {
        const response = await (attempt ? attempt.run(call) : call())
        if (request.aborted || blocked(response)) {
          await response.body?.cancel()
          request.throwIfAborted()
          attempt?.finish('返回网页或 JSON')
          return { control, error: Error('视频地址返回网页或 JSON'), retry: '返回网页或 JSON' }
        }
        attempt?.finish()
        return { control, response }
      } catch (error) {
        attempt?.finish(request.aborted ? '已取消' : failure(error))
        return { control, error, retry: retryable(error) ? failure(error) : '' }
      }
    }
    const first = send('primary', '首选出口', direct, primary)
    let timer: ReturnType<typeof setTimeout> | undefined
    const slow = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), delay)
    })
    const early = await Promise.race([first, slow])
    clearTimeout(timer)
    signal.throwIfAborted()
    if (early?.response) return early.response
    if (early && !early.retry) throw early.error

    const second = send(
      'fallback',
      early ? '切换至备用 · ' + early.retry : '并行备用 · 直连响应慢',
      backup,
      fallback,
    )
    let result = early ? await second : await Promise.race([first, second])
    if (!early && !result.response) {
      signal.throwIfAborted()
      if (result.control === direct && !result.retry) {
        backup.abort()
        throw result.error
      }
      result = await (result.control === direct ? second : first)
    }
    signal.throwIfAborted()
    if (!result.response) throw result.error
    // 只取消未采用的出口。返回的响应体仍跟随原客户端的取消信号。
    if (result.control === direct) backup.abort()
    else direct.abort()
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
      const memo = directOnly ? undefined : preferred.get(origin)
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
          directOnly ? '国内线路检测 · 仅直连' : useFallback ? '沿用备用 · ' + memo.reason : '首选出口',
          AbortSignal.any([signal, timeout.signal]),
        )
        if (!blocked(r)) return r
        await r.body?.cancel()
        if (directOnly) throw Error('视频地址返回网页或 JSON')
      } catch (error) {
        signal.throwIfAborted()
        if (directOnly) throw error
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
