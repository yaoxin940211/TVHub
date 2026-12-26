import { ref } from 'vue'

export function controlTimeout(hide: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  function cancel() {
    clearTimeout(timer)
  }
  function reset() {
    cancel()
    timer = setTimeout(hide, 3000)
  }
  return { reset, cancel }
}

type LandscapeOrientation = ScreenOrientation & { lock?: (mode: 'landscape') => Promise<void> }

// Fullscreen the outer box so the inner stage can rotate even in native fullscreen.
export function playerScreen(element: () => HTMLElement | undefined) {
  const expanded = ref(false)
  let locked: ScreenOrientation | undefined
  function leave() {
    expanded.value = false
    if (locked) {
      locked.unlock?.()
      locked = undefined
    }
    const el = element()
    if (el && el.ownerDocument.fullscreenElement === el)
      void el.ownerDocument.exitFullscreen().catch(() => {})
  }
  async function landscape(web = false) {
    if (expanded.value) return leave()
    const el = element()
    if (!el) return
    expanded.value = true
    if (web) return
    const doc = el.ownerDocument
    try {
      await el.requestFullscreen()
      if (doc.fullscreenElement !== el) return
      if (!expanded.value) return await doc.exitFullscreen()
      const orientation = doc.defaultView?.screen.orientation as LandscapeOrientation | undefined
      if (orientation?.lock) {
        await orientation.lock('landscape')
        if (expanded.value) locked = orientation
        else orientation.unlock?.()
      }
    } catch {
      // The portrait CSS layout also works without fullscreen or orientation permission.
    }
  }
  function fullscreenChanged() {
    const el = element()
    if (expanded.value && el && el.ownerDocument.fullscreenElement !== el) leave()
  }
  return { expanded, landscape, leave, fullscreenChanged }
}
