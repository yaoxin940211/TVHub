// 手机接上鼠标后仍用移动界面，触屏电脑则按主要输入方式判断。
export function usesMobileControls(userAgent: string, coarse: boolean, hover: boolean) {
  return /\b(?:Mobile|iPhone|iPad|iPod)\b/i.test(userAgent) || (coarse && !hover)
}

type Key = Pick<KeyboardEvent, 'key'> & Partial<KeyboardEvent>
const common = {
  ArrowUp: 'louder',
  ArrowDown: 'quieter',
  ' ': 'toggle',
  Enter: 'toggle',
  k: 'toggle',
  MediaPlayPause: 'toggle',
  MediaPlay: 'play',
  MediaPause: 'pause',
  m: 'mute',
  f: 'fullscreen',
  p: 'list',
  w: 'web',
  Escape: 'escape',
  '?': 'help',
} as const
const channels = {
  ArrowLeft: 'previous',
  PageUp: 'previous',
  ChannelDown: 'previous',
  MediaTrackPrevious: 'previous',
  ArrowRight: 'next',
  PageDown: 'next',
  ChannelUp: 'next',
  MediaTrackNext: 'next',
} as const
const video = {
  ArrowLeft: 'rewind',
  j: 'rewind',
  MediaRewind: 'rewind',
  ArrowRight: 'forward',
  l: 'forward',
  MediaFastForward: 'forward',
  '[': 'slower',
  ']': 'faster',
  Home: 'start',
} as const

function lookup<T extends object>(map: T, key: string) {
  return Object.hasOwn(map, key) ? map[key as keyof T] : undefined
}
export function playerKey(e: Key, live: boolean) {
  if (
    !e.key ||
    e.defaultPrevented ||
    e.isComposing ||
    e.altKey ||
    e.metaKey ||
    e.ctrlKey ||
    (e.shiftKey && e.key !== '?')
  )
    return
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key
  if (!live && /^[0-9]$/.test(key)) return e.repeat ? 'ignore' : 'percent'
  const action = lookup(common, key) ?? (live ? lookup(channels, key) : lookup(video, key))
  if (action && e.repeat && !['louder', 'quieter', 'rewind', 'forward'].includes(action)) return 'ignore'
  return action
}

// A focused native control owns its navigation keys. When the page itself has
// focus, only the onscreen player may handle keys (including in a local dialog).
export function inPlayer(e: KeyboardEvent, root: HTMLElement) {
  const target = e.target
  if (!(target instanceof HTMLElement) || target.isContentEditable) return false
  if (document.fullscreenElement && document.fullscreenElement !== root) return false
  if (root.contains(target)) {
    if (e.key === 'Escape') return true
    if (target.closest('input, textarea, select, [role="textbox"], [role="slider"], [role="menu"]'))
      return false
    return !((e.key === ' ' || e.key === 'Enter') && target.closest('button, a, [role="button"]'))
  }
  if (target !== document.body && target !== document.documentElement) return false
  if (document.querySelector('dialog[open], [aria-modal="true"]')) return false
  const box = root.getBoundingClientRect()
  return box.bottom > 0 && box.top < window.innerHeight
}

// Trackpads send many small pixel deltas for one movement. A line or page
// event already represents a discrete wheel step.
export function wheelSteps() {
  let pending = 0,
    last = 0
  return (delta: number, mode: number, now: number) => {
    if (now - last > 200 || pending * delta < 0) pending = 0
    last = now
    pending += delta
    if (!mode && Math.abs(pending) < 40) return 0
    pending = 0
    return -Math.sign(delta)
  }
}

type Sound = Pick<HTMLMediaElement, 'volume' | 'muted'>
export function soundControl() {
  let last = 0.5
  function set(media: Sound, level: number) {
    const value = Math.max(0, Math.min(1, Math.round(level * 100) / 100))
    const before = media.volume
    try {
      media.volume = value
    } catch {
      return false
    }
    // Some mobile browsers ignore assignments without throwing.
    if (Math.abs(media.volume - value) > 0.005) return false
    if (before > 0) last = before
    media.muted = value === 0
    return true
  }
  function step(media: Sound, direction: number) {
    return set(media, media.volume + direction * 0.05)
  }
  function toggle(media: Sound) {
    if (!media.volume) return set(media, last)
    media.muted = !media.muted
    return true
  }
  return { set, step, toggle }
}

export function seekTarget(current: number, delta: number, duration: number) {
  if (!(duration > 0) || !Number.isFinite(duration) || !Number.isFinite(current + delta)) return
  return Math.max(0, Math.min(duration, current + delta))
}

type Rect = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>
export function stagePoint(rect: Rect, clientX: number, clientY: number, rotated: boolean) {
  const x = (clientX - rect.left) / rect.width
  const y = (clientY - rect.top) / rect.height
  return rotated ? { x: y, y: 1 - x } : { x, y }
}

export function timelineRatio(rect: Rect, clientX: number, clientY: number, rotated: boolean) {
  return Math.max(0, Math.min(1, stagePoint(rect, clientX, clientY, rotated).x))
}

export function gestureAxis(dx: number, dy: number, fullscreen: boolean, live: boolean) {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < 12) return
  if (Math.abs(dx) > Math.abs(dy)) return live ? 'cancel' : 'seek'
  return fullscreen ? 'volume' : 'cancel'
}
