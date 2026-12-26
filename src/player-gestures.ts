import { gestureAxis, stagePoint } from './player-input'

interface Actions {
  live: boolean
  expanded: () => boolean
  rotated: () => boolean
  volume: () => number
  position: () => number
  duration: () => number
  adjust: (level: number) => void
  preview: (delta: number, from: number) => void
  commit: (cancel: boolean) => void
  skip: (direction: -1 | 1) => void
  toggle: () => void
  fullscreen: () => void
  tap: () => void
}
interface Drag {
  id: number
  rect: DOMRect
  rotated: boolean
  x: number
  y: number
  volume: number
  start: number
  axis?: ReturnType<typeof gestureAxis>
}

// Only gestures on the picture are handled here. Buttons and sliders keep
// their native clicks, keyboard handling and pointer capture.
export function playerGestures(actions: Actions) {
  let drag: Drag | undefined
  let tap: { at: number; zone: number } | undefined
  let mouseTimer: ReturnType<typeof setTimeout> | undefined
  let touch = false
  function cancel() {
    if (drag?.axis === 'seek') actions.commit(true)
    drag = undefined
    tap = undefined
    clearTimeout(mouseTimer)
  }
  function pointerdown(e: PointerEvent) {
    if (!e.isPrimary) return cancel()
    touch = e.pointerType === 'touch'
    if (!touch) return
    const el = e.currentTarget as HTMLElement
    const rect = el.getBoundingClientRect()
    const rotated = actions.rotated()
    drag = {
      id: e.pointerId,
      rect,
      rotated,
      volume: actions.volume(),
      start: actions.position(),
      ...stagePoint(rect, e.clientX, e.clientY, rotated),
    }
    el.setPointerCapture?.(e.pointerId)
  }
  function pointermove(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return
    const { rect, rotated, x, y, volume } = drag
    const point = stagePoint(rect, e.clientX, e.clientY, rotated)
    const dx = point.x - x,
      dy = point.y - y
    drag.axis ??= gestureAxis(
      dx * (rotated ? rect.height : rect.width),
      dy * (rotated ? rect.width : rect.height),
      actions.expanded(),
      actions.live,
    )
    if (drag.axis === 'seek') {
      // Preview continuously, but only make one media request when released.
      actions.preview(Math.round(dx * Math.min(actions.duration(), 120)), drag.start)
    } else if (drag.axis === 'volume') actions.adjust(volume - dy * 1.5)
  }
  function pointerup(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return
    const { x, axis } = drag
    drag = undefined
    if (axis) {
      tap = undefined
      if (axis === 'seek') actions.commit(false)
      return
    }
    const zone = x < 0.33 ? -1 : x > 0.67 ? 1 : 0
    if (tap && tap.zone === zone && e.timeStamp - tap.at < 320) {
      tap = undefined
      if (zone && !actions.live) actions.skip(zone)
      else actions.toggle()
    } else {
      tap = { at: e.timeStamp, zone }
      actions.tap()
    }
  }
  function click(e: MouseEvent) {
    if (touch) return
    clearTimeout(mouseTimer)
    if (e.detail === 2) actions.fullscreen()
    else mouseTimer = setTimeout(actions.toggle, 250)
  }
  return { events: { pointerdown, pointermove, pointerup, pointercancel: cancel, click }, cancel }
}
