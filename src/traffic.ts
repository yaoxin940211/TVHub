import { Response } from 'undici'
import { bytes, type Metric } from './runtime.ts'
import type { FetchMedia } from './download-media.ts'

export function meter(get: FetchMedia, key: Metric): FetchMedia {
  return async (url, signal, range) => {
    const r = await get(url, signal, range)
    if (!r.body) return r
    async function* meterBytes() {
      for await (const chunk of r.body!) {
        bytes(key, chunk.length)
        yield chunk
      }
    }
    return Object.defineProperty(
      new Response(meterBytes(), { headers: r.headers, status: r.status }),
      'url',
      { value: r.url || url },
    )
  }
}
