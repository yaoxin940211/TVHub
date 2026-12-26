import { Response } from 'undici'
import type { FetchMedia } from './download-media.ts'
import { bytes } from './runtime.ts'

// Fan out identical in-flight reads without delaying the first client's
// first byte. Each reader owns its own cancellation. Stop accepting late
// joiners on long streams and bound the retained prefix across all flights.
type Consumer = { stream: ReadableStreamDefaultController<Uint8Array>; drop: () => void }
type Flight = {
  abort: AbortController
  clients: Set<Consumer>
  prefix: Uint8Array[]
  length: number
  headers: Promise<Response>
  started: boolean
  sharing: boolean
  waiting: number
}
const maxFlight = 8 * 1024 * 1024
const budget = 48 * 1024 * 1024
export function shareMedia(get: FetchMedia): FetchMedia {
  const active = new Map<string, Flight>()
  let memory = 0
  return async (url, signal, range) => {
    signal.throwIfAborted()
    const key = url + '\n' + (range || '')
    let f = active.get(key)
    if (!f) {
      if (active.size >= 24 || memory >= budget) return get(url, signal, range)
      const abort = new AbortController()
      f = {
        abort,
        clients: new Set(),
        prefix: [],
        length: 0,
        headers: get(url, abort.signal, range),
        started: false,
        sharing: true,
        waiting: 0,
      }
      active.set(key, f)
    }
    const flight = f
    function detach() {
      if (!flight.sharing) return
      if (active.get(key) === flight) active.delete(key)
      flight.sharing = false
      memory -= flight.length
      flight.prefix = []
    }
    function release() {
      if (!flight.clients.size && !flight.waiting) {
        detach()
        flight.abort.abort()
      }
    }
    flight.waiting++
    let rejectAbort: (error: unknown) => void
    const cancelled = new Promise<never>((_, reject) => {
      rejectAbort = reject
    })
    const cancel = () => rejectAbort(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    let r: Response
    try {
      r = await Promise.race([flight.headers, cancelled])
    } catch (e) {
      if (!signal.aborted) detach()
      throw e
    } finally {
      signal.removeEventListener('abort', cancel)
      flight.waiting--
      if (signal.aborted) release()
    }
    signal.throwIfAborted()
    const size = Number(r.headers.get('content-length'))
    if (!r.body || size > maxFlight || !flight.sharing) {
      detach()
      if (flight.started) return get(url, signal, range)
      flight.started = true
      const onAbort = () => flight.abort.abort()
      signal.addEventListener('abort', onAbort, { once: true })
      return r
    }
    const joined = flight.started
    let client: Consumer
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        const onAbort = () => {
          stream.error(signal.reason)
          client.drop()
        }
        client = {
          stream,
          drop: () => {
            signal.removeEventListener('abort', onAbort)
            flight.clients.delete(client)
            release()
          },
        }
        flight.clients.add(client)
        signal.addEventListener('abort', onAbort, { once: true })
        if (joined) bytes('merged', flight.length)
        for (const chunk of flight.prefix) stream.enqueue(chunk)
      },
      cancel() {
        client.drop()
      },
    })
    if (!joined) {
      flight.started = true
      void (async () => {
        try {
          for await (const chunk of r.body!) {
            if (flight.abort.signal.aborted) break
            if (flight.sharing) {
              if (memory + chunk.length > budget || flight.length + chunk.length > maxFlight) detach()
              else {
                flight.prefix.push(chunk)
                flight.length += chunk.length
                memory += chunk.length
              }
            }
            bytes('merged', Math.max(0, flight.clients.size - 1) * chunk.byteLength)
            for (const client of flight.clients) client.stream.enqueue(chunk)
            if (!flight.sharing && flight.clients.size) {
              // A chunked response may have turned out to be a whole movie.
              // Respect downstream backpressure once it exceeds the join window.
              while (flight.clients.size && [...flight.clients].some((c) => (c.stream.desiredSize ?? 1) < -8))
                await new Promise((resolve) => setTimeout(resolve, 10))
            }
          }
          for (const client of flight.clients) client.stream.close()
        } catch (e) {
          for (const client of flight.clients) client.stream.error(e)
        } finally {
          detach()
          for (const client of flight.clients) client.drop()
        }
      })()
    }
    const copy = new Response(body, { status: r.status, headers: r.headers })
    return Object.defineProperty(copy, 'url', { value: r.url || url })
  }
}
