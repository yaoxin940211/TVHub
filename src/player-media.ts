import { computed, ref, shallowRef, watch } from 'vue'

type WebKitVideo = HTMLVideoElement & {
  webkitSupportsPresentationMode?: (mode: string) => boolean
  webkitPresentationMode?: string
  webkitSetPresentationMode?: (mode: string) => void
}

function standardPip(v: HTMLVideoElement) {
  return document.pictureInPictureEnabled && typeof v.requestPictureInPicture === 'function'
}
function supportsPip(v?: WebKitVideo) {
  if (!v || v.disablePictureInPicture) return false
  if (standardPip(v)) return true
  return !!(
    v.readyState &&
    v.webkitSetPresentationMode &&
    v.webkitSupportsPresentationMode?.('picture-in-picture')
  )
}

export async function togglePicture(v: WebKitVideo) {
  if (document.pictureInPictureElement === v) await document.exitPictureInPicture()
  else if (standardPip(v)) await v.requestPictureInPicture()
  else
    v.webkitSetPresentationMode?.(
      v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture',
    )
}

// Live streams can reuse the same element across channels. Episodes may
// replace it entirely. In both cases the element is the source of truth.
export function usePlayerMedia(
  element: () => HTMLVideoElement | undefined,
  live: boolean,
  reveal: () => void,
) {
  const time = ref(0),
    duration = ref(0),
    height = ref(0),
    rate = ref(1)
  const paused = ref(true),
    waiting = ref(false),
    muted = ref(false),
    volume = ref(1)
  const pip = ref(false)
  const segments = shallowRef<{ start: number; end: number }[]>([])
  const ahead = computed(() => {
    const current = segments.value.find((s) => s.start <= time.value + 0.05 && s.end > time.value)
    return current ? Math.floor(current.end - time.value) : 0
  })

  watch(
    element,
    (v, _, cleanup) => {
      function playback() {
        time.value = v?.currentTime || 0
        paused.value = !v || v.paused
        rate.value = v?.playbackRate ?? 1
      }
      function sound() {
        muted.value = !!v?.muted || v?.volume === 0
        volume.value = v?.volume ?? 1
      }
      function progress() {
        if (live) return
        const b = v?.buffered
        segments.value = b
          ? Array.from({ length: b.length }, (_, i) => ({ start: b.start(i), end: b.end(i) }))
          : []
      }
      function metadata() {
        duration.value = v && !live && Number.isFinite(v.duration) ? v.duration : 0
        height.value = v?.videoHeight || 0
        pip.value = supportsPip(v)
        progress()
      }
      function ready() {
        waiting.value = false
        playback()
        reveal()
      }
      ready()
      metadata()
      sound()
      if (!v) return
      const controller = new AbortController()
      const opt = { signal: controller.signal }
      for (const event of ['timeupdate', 'seeked', 'ratechange']) v.addEventListener(event, playback, opt)
      v.addEventListener('volumechange', sound, opt)
      for (const event of ['progress', 'loadeddata', 'seeked']) v.addEventListener(event, progress, opt)
      for (const event of ['loadedmetadata', 'durationchange', 'resize', 'emptied'])
        v.addEventListener(event, metadata, opt)
      for (const event of ['playing', 'pause', 'ended', 'error', 'emptied'])
        v.addEventListener(event, ready, opt)
      v.addEventListener(
        'waiting',
        () => {
          waiting.value = !v.paused
          playback()
        },
        opt,
      )
      cleanup(() => controller.abort())
    },
    { immediate: true },
  )
  return { time, duration, height, rate, paused, waiting, muted, volume, pip, segments, ahead }
}
