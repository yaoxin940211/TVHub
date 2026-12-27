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
type WebKitVideo = HTMLVideoElement & {
  webkitSupportsFullscreen?: boolean
  webkitEnterFullscreen?: () => void
}

// iPhone can present just the video. The system owns the controls and exit,
// so keep the page in its inline layout underneath the native player.
function presentVideo(video?: WebKitVideo) {
  if (!video?.webkitEnterFullscreen || video.webkitSupportsFullscreen === false) return false
  try {
    video.webkitEnterFullscreen()
    return true
  } catch {
    return false
  }
}

// Fullscreen the outer box so the inner stage can rotate even in native fullscreen.
export function playerScreen(
  element: () => HTMLElement | undefined,
  video: () => HTMLVideoElement | undefined,
) {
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
    const doc = el.ownerDocument
    if (web) {
      expanded.value = true
      return
    }
    if (doc.fullscreenEnabled === false || !el.requestFullscreen) {
      expanded.value = !presentVideo(video())
      return
    }
    expanded.value = true
    try {
      await el.requestFullscreen({ navigationUI: 'hide' })
    } catch {
      if (expanded.value && presentVideo(video())) expanded.value = false
      return
    }
    if (doc.fullscreenElement !== el) return
    if (!expanded.value) return doc.exitFullscreen().catch(() => {})
    try {
      const orientation = doc.defaultView?.screen.orientation as LandscapeOrientation | undefined
      if (orientation?.lock) {
        await orientation.lock('landscape')
        if (expanded.value) locked = orientation
        else orientation.unlock?.()
      }
    } catch {
      // Keep fullscreen and rotate the stage in CSS when landscape locking is denied.
    }
  }
  function fullscreenChanged() {
    const el = element()
    if (expanded.value && el && el.ownerDocument.fullscreenElement !== el) leave()
  }
  return { expanded, landscape, leave, fullscreenChanged }
}
