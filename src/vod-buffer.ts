import Hls, {
  type Fragment,
  type FragmentLoaderContext,
  type Loader,
  type LoaderCallbacks,
  type LoaderConfiguration,
} from 'hls.js'

type Context = FragmentLoaderContext
type Callbacks = LoaderCallbacks<Context>
export type BufferMode = 'fast' | 'auto' | 'large' | 'custom'
export type BufferSettings = { mode: BufferMode; seconds: number }
export const defaultBuffer: BufferSettings = { mode: 'auto', seconds: 90 }
export function bufferTarget(rate: number, settings: BufferSettings, stress = 0) {
  const configured = Number.isFinite(settings.seconds) ? Math.max(15, Math.min(240, settings.seconds)) : 90
  const base =
    settings.mode === 'custom'
      ? configured
      : settings.mode === 'large'
        ? 150
        : settings.mode === 'fast'
          ? 25
          : stress >= 2
            ? 135
            : stress === 1
              ? 85
              : 45
  const seconds = Math.min(settings.mode === 'auto' ? 180 : 300, Math.ceil(base * rate))
  const max = base === 45 ? Math.min(120, Math.ceil(75 * rate)) : Math.min(320, seconds + 30)
  const slots = settings.mode === 'fast' ? 2 : Math.min(5, Math.ceil((stress || base > 100 ? 4 : 3) * rate))
  const ahead =
    settings.mode === 'fast'
      ? 2
      : base > 100
        ? 8
        : stress
          ? 6
          : rate > 1
            ? Math.min(8, Math.ceil(5 * rate))
            : 3
  return { seconds, max, slots, ahead }
}
const maxBytes = 8 * 1024 * 1024

// Keep a small window of upcoming standalone VOD segments in this player only.
// Native HLS loaders still handle ranges, partial fragments, keys and playlists.
function lookAhead(fragments: Fragment[], current: Fragment, origin: string, rate: number, count: number) {
  if (typeof current.sn !== 'number' || current.type !== 'main') return []
  const index = current.sn - Number(fragments[0]?.sn)
  if (fragments[index] !== current) return []
  const next: Fragment[] = []
  let seconds = 0
  const window = count
  for (const f of fragments.slice(index + 1, index + window + 1)) {
    if (
      f.gap ||
      f.byteRange.length ||
      f.encrypted ||
      f.cc !== current.cc ||
      seconds >= Math.max(15, count * 4) * rate
    )
      break
    if (!f.url || f.url === current.url || next.some((p) => p.url === f.url)) break
    if (!f.url.startsWith(origin + '/media/')) break
    next.push(f)
    seconds += f.duration
  }
  return next
}

export function bufferVod(engine: Hls, origin = location.origin, initial = defaultBuffer) {
  let rate = 1,
    settings = initial,
    stress = 0
  let target = bufferTarget(rate, settings)
  let normal = 0,
    slow = 0
  function configure() {
    target = bufferTarget(rate, settings, stress)
    engine.config.maxBufferLength = target.seconds
    engine.config.maxMaxBufferLength = target.max
  }
  configure()
  engine.on(Hls.Events.FRAG_BUFFERED, (_, data) => {
    const stats = data.frag.stats.loading
    if (!stats || !data.frag.duration || data.frag.type !== 'main') return
    const ratio = ((stats.end - stats.start) * rate) / (1000 * data.frag.duration)
    if (!Number.isFinite(ratio) || ratio <= 0) return
    if (ratio > 0.72) {
      slow++
      normal = 0
    } else {
      normal++
      slow = 0
    }
    if (slow >= 2 || normal >= 8) {
      stress = Math.max(0, Math.min(2, stress + (slow ? 1 : -1)))
      normal = slow = 0
      configure()
    }
  })
  let cursor: { ctx: Context; config: LoaderConfiguration; fragments: Fragment[] } | undefined
  const skipped = new WeakSet<Fragment>()
  const makeLoader = () => new engine.config.loader(engine.config) as Loader<Context>
  const queue = new Map<Fragment, ReturnType<typeof preview>>()
  const trim = (keep: Fragment[] = []) => {
    for (const [part, job] of queue)
      if (!keep.includes(part)) {
        queue.delete(part)
        job.loader.destroy()
      }
  }
  engine.on(Hls.Events.DESTROYING, () => {
    cursor = undefined
    trim()
  })
  function fill() {
    if (!cursor) return
    const { ctx, config, fragments } = cursor
    const next = lookAhead(fragments, ctx.frag, origin, rate, target.ahead)
    trim(next)
    // Leave one HTTP connection for the current fragment. Refill idle slots
    // even when an earlier, slower fragment is holding up the decoder.
    let slots = target.slots
    for (const job of queue.values()) if (!job.done) slots--
    for (const part of next) {
      if (slots <= 0 || skipped.has(part)) break
      if (queue.has(part)) continue
      const job = preview({ ...ctx, frag: part, url: part.url }, config)
      queue.set(part, job)
      slots--
      job.start()
    }
  }
  function changeRate(value: number, config?: BufferSettings, stall = false) {
    rate = Number.isFinite(value) ? Math.min(2, Math.max(1, value)) : 1
    if (config) settings = config
    if (stall) stress = Math.min(2, stress + 1)
    configure()
    fill()
  }
  if (!engine.config.progressive) return changeRate

  // Let hls.js own network timeouts, parsing and retries. Until a fragment
  // becomes current, hold its progress events in the order they arrived.
  function preview(ctx: Context, config: LoaderConfiguration) {
    const loader = makeLoader()
    const buffered: Array<(cb: Callbacks) => void> = []
    let receiver: Callbacks | undefined
    const send = (event: (cb: Callbacks) => void) => {
      if (receiver) event(receiver)
      else buffered.push(event)
    }
    const discard = () => {
      skipped.add(ctx.frag)
      queue.delete(ctx.frag)
      loader.destroy()
    }
    const start = () =>
      loader.load(
        ctx,
        { ...config },
        {
          onProgress(stats, context, data, info) {
            if (
              !receiver &&
              (Math.max(stats.total, stats.loaded) > maxBytes ||
                Array.from(queue.values()).reduce((sum, j) => sum + j.loader.stats.loaded, 0) >
                  32 * 1024 * 1024)
            )
              return discard()
            send((cb) => cb.onProgress?.(stats, context, data, info))
          },
          onSuccess(...args) {
            done = true
            send((cb) => cb.onSuccess(...args))
            if (!receiver) fill()
          },
          onError(...args) {
            if (receiver) receiver.onError(...args)
            else discard()
          },
          onTimeout(...args) {
            if (receiver) receiver.onTimeout(...args)
            else discard()
          },
          onAbort(...args) {
            receiver?.onAbort?.(...args)
          },
        },
      )
    let done = false
    return {
      get done(): boolean {
        return done
      },
      loader,
      start,
      attach(cb: Callbacks) {
        receiver = cb
        for (const event of buffered) event(cb)
        buffered.length = 0
      },
    }
  }

  engine.config.fLoader = class implements Loader<Context> {
    private active = makeLoader()
    stats = this.active.stats
    context: Context | null = null
    destroy() {
      this.active.destroy()
      this.context = null
    }
    abort() {
      this.active.abort()
    }
    load(ctx: Context, config: LoaderConfiguration, cb: Callbacks) {
      this.context = ctx
      const { frag } = ctx
      const details = engine.levels[frag.level]?.details
      if (!details || details.live || frag.type !== 'main' || ctx.part || frag.sn === 'initSegment')
        return this.active.load(ctx, config, cb)
      if (ctx.rangeEnd || frag.encrypted || frag.gap) {
        cursor = undefined
        trim()
        // Keep FetchLoader's streaming path, but flush AES-128 only at EOF.
        // Infinity also returns the full payload on success after the progress
        // callback may have transferred its buffer to the transmuxer worker.
        if (frag.encrypted && frag.decryptdata?.method === 'AES-128')
          return this.active.load(ctx, { ...config, highWaterMark: Number.MAX_SAFE_INTEGER }, cb)
        return this.active.load(ctx, config, cb)
      }
      const pending = queue.get(frag)
      queue.delete(frag)
      cursor = { ctx, config, fragments: details.fragments }
      trim(lookAhead(details.fragments, frag, origin, rate, target.ahead))
      if (!pending) this.active.load(ctx, config, cb)
      else {
        this.active.destroy()
        this.active = pending.loader
        this.active.stats.retry = this.stats.retry
        frag.stats = this.stats = this.active.stats
        // Match the asynchronous native loader, even on a complete cache hit.
        queueMicrotask(() => {
          if (this.context && !this.stats.aborted) pending.attach(cb)
        })
      }
      fill()
    }
  }
  return changeRate
}
