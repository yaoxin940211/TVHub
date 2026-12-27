import { Agent, buildConnector } from 'undici'

function portConflict(error: NodeJS.ErrnoException): boolean {
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(portConflict)
  return (
    error.code === 'EADDRINUSE' ||
    (error.code === 'EADDRNOTAVAIL' && (error.syscall === 'bind' || error.syscall === 'connect')) ||
    (error.code === 'EACCES' && error.syscall === 'bind')
  )
}

export function createOutboundPorts(value?: string, setting = 'TVHUB_OUTBOUND_PORT_RANGE') {
  if (!value?.trim()) return
  const match = /^(\d{1,5})-(\d{1,5})$/.exec(value.trim())
  const first = Number(match?.[1])
  const last = Number(match?.[2])
  if (!match || first < 1 || last > 65535 || first > last)
    throw Error(setting + ' 的端口段应在 1 至 65535 之间，如 35000-35999')

  // 所有连接池共用游标。建立连接期间也占用端口，避免并发请求争抢同一端口。
  const busy = new Set<number>()
  let next = first
  const advance = (port: number) => (port === last ? first : port + 1)
  function connect(options: buildConnector.BuildOptions): buildConnector.connector {
    return (target, done) => {
      const deadline = Date.now() + (options.timeout ?? 10000)
      let remaining = last - first + 1
      let candidate = next
      function attempt() {
        while (remaining && busy.has(candidate)) {
          remaining--
          candidate = advance(candidate)
        }
        if (!remaining)
          return queueMicrotask(() =>
            done(Error('TVHub 出站端口段 ' + first + '-' + last + ' 无可用端口'), null),
          )
        const localPort = candidate
        remaining--
        candidate = advance(candidate)
        next = candidate
        busy.add(localPort)
        const release = () => busy.delete(localPort)
        const timeout = Math.max(1, deadline - Date.now())
        try {
          const dial = buildConnector({ ...options, localPort, timeout, maxCachedSessions: 0 })
          dial(target, (err, socket) => {
            if (err) {
              release()
              if (portConflict(err) && Date.now() < deadline) return attempt()
              return done(err, null)
            }
            socket.once('close', release)
            done(null, socket)
          })
        } catch (error) {
          release()
          done(error as Error, null)
        }
      }
      attempt()
    }
  }
  return { first, last, connect }
}

export const outboundPorts = createOutboundPorts(process.env.TVHUB_OUTBOUND_PORT_RANGE)

export type PortRange = NonNullable<ReturnType<typeof createOutboundPorts>>

export function createMediaPorts(value?: string, general?: PortRange) {
  if (!value?.trim()) return
  const setting = 'TVHUB_MEDIA_PORT_RANGES'
  const parts = value.split(',')
  const primary = createOutboundPorts(parts[0], setting)
  const fallback = createOutboundPorts(parts[1], setting)
  if (parts.length !== 2 || !primary || !fallback)
    throw Error(setting + ' 需要两个端口段，如 35000-35999,36000-36999')
  const overlap = (a: PortRange, b: PortRange) => a.first <= b.last && b.first <= a.last
  if (overlap(primary, fallback) || (general && (overlap(primary, general) || overlap(fallback, general))))
    throw Error(setting + ' 的两个端口段须互不重叠，并避开 TVHUB_OUTBOUND_PORT_RANGE')
  return { primary, fallback }
}

export const mediaPorts = createMediaPorts(process.env.TVHUB_MEDIA_PORT_RANGES, outboundPorts)

export function outboundConnect(ports: PortRange | undefined, options: buildConnector.BuildOptions) {
  return ports?.connect(options) ?? options
}

// 仅供固定的备用 DNS 和版本检查地址使用。片源仍走 network.ts 的地址校验。
export const fixedDispatcher = outboundPorts ? new Agent({ connect: outboundPorts.connect({}) }) : undefined
