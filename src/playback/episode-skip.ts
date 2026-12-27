import { ref } from 'vue'

// A zero duration disables that end of the episode.
export type SkipSettings = { intro: number; outro: number }
type Playback = Pick<HTMLVideoElement, 'duration' | 'currentTime' | 'playbackRate' | 'paused' | 'seeking'>

export function validSkip(s: SkipSettings, duration: number) {
  return (
    Number.isSafeInteger(s.intro) &&
    s.intro >= 0 &&
    Number.isSafeInteger(s.outro) &&
    s.outro >= 0 &&
    Number.isFinite(duration) &&
    s.intro + s.outro < Math.floor(duration)
  )
}

export function useEpisodeSkip(initial?: SkipSettings) {
  const settings = ref(
    initial && validSkip(initial, Number.MAX_SAFE_INTEGER) ? initial : { intro: 0, outro: 0 },
  )
  const skipped = ref(0)
  const countdown = ref(0)
  let keep = false

  function reset(sameEpisode: boolean) {
    skipped.value = countdown.value = 0
    if (!sameEpisode) keep = false
  }
  function endAt(duration: number) {
    return !keep && validSkip(settings.value, duration) ? duration - settings.value.outro : duration
  }
  function keepCredits() {
    keep = true
    countdown.value = 0
  }
  function seek(time: number, duration: number) {
    if (time < skipped.value || time >= skipped.value + 5) skipped.value = 0
    countdown.value = 0
    if (time >= endAt(duration) && duration > 0) keepCredits()
  }
  function apply(next: SkipSettings, v?: Playback) {
    const preserveCredits = next.outro === settings.value.outro
    settings.value = next
    reset(preserveCredits)
    if (v) seek(v.currentTime, v.duration)
  }
  function startAt(duration: number, offset?: number) {
    // Even zero is an explicit position when changing sources.
    if (offset !== undefined && offset >= 0 && offset < duration) {
      seek(offset, duration)
      return offset
    }
    skipped.value = validSkip(settings.value, duration) ? settings.value.intro : 0
    return skipped.value
  }
  function update(v: Playback, hasNext: boolean) {
    if (v.currentTime >= skipped.value + 5) skipped.value = 0
    const end = endAt(v.duration)
    if (!hasNext || v.seeking || !(end < v.duration)) {
      countdown.value = 0
      return false
    }
    const left = (end - v.currentTime) / v.playbackRate
    countdown.value = left > 0 && left <= 5 ? Math.ceil(left) : 0
    return left <= 0 && !v.paused
  }
  return { settings, skipped, countdown, reset, endAt, keepCredits, seek, apply, startAt, update }
}
