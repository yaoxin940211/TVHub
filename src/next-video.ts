// The proxy has already rewritten these to local opaque references.
// Only preheat ordinary VOD files, never live streams, keys or external URLs.
async function read(url: string, signal: AbortSignal, range = false) {
  if (!/^\/media\/[\w.-]+$/.test(url)) throw Error('清单路径不可用')
  const response = await fetch(url, {
    signal,
    priority: 'low',
    headers: range ? { Range: 'bytes=0-1048575' } : undefined,
  })
  if (!response.ok || (range && response.status !== 206)) {
    await response.body?.cancel()
    throw Error('暂时无法预加载')
  }
  return response
}
export type NextPlan = { files: string[]; mp4: boolean }
export async function nextPlan(path: string, signal: AbortSignal): Promise<NextPlan | undefined> {
  if (path.endsWith('.mp4')) return { files: [path], mp4: true }
  for (let depth = 0; depth < 4; depth++) {
    const text = await (await read(path, signal)).text()
    if (/^#EXT-X-(?:KEY|SESSION-KEY|BYTERANGE|GAP|DISCONTINUITY)(?:\s|:|$)/m.test(text)) return
    const master = text.match(/^#EXT-X-STREAM-INF:.+\r?\n([^#\r\n]+)/m)
    if (master) {
      path = master[1]
      continue
    }
    if (!text.includes('#EXT-X-ENDLIST')) return
    const init = text.match(/^#EXT-X-MAP:.*URI="([^"]+)"/m)?.[1]
    const files = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .slice(0, 2)
    if (!files.length) return
    if (init) files.unshift(init)
    return { files, mp4: false }
  }
}
export async function prepareNext(plan: NextPlan, signal: AbortSignal) {
  for (const url of plan.files) {
    const res = await read(url, signal, plan.mp4)
    const stream = res.body?.getReader()
    if (!stream) throw Error('预加载无数据')
    let size = 0
    while (!signal.aborted) {
      const part = await stream.read()
      if (part.done) break
      size += part.value.length
      if (size > 8 * 1024 * 1024) {
        await stream.cancel()
        throw Error('预加载分片过大')
      }
    }
    signal.throwIfAborted()
    if (!size) throw Error('预加载无数据')
  }
}
