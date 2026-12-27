import { ref, type Ref } from 'vue'
import type { Source, Part } from '../shared/vod'
import type { Choice } from '../vod-selection'
import { bufferLeft } from '../playback-client'
import { prepareNext, nextPlan, type NextPlan } from '../next-video'

// Keep preloading independent from the current player's source and cancellation lifecycle.
export function useNext(
  line: Ref<Source | undefined>,
  nextPart: Readonly<Ref<Part | undefined>>,
  speed: Ref<number>,
  waiting: () => boolean,
  select: (source: Source, part: Part) => Promise<Choice | undefined>,
) {
  let generation = 0
  const prepared = ref('')
  let nextLoad: AbortController | undefined
  let nextRoute: Choice | undefined
  let nextPhase = 0
  let preparedPlan: NextPlan | undefined
  function cancelNext() {
    generation++
    nextLoad?.abort()
    nextLoad = undefined
    nextPhase = 0
    nextRoute = undefined
    preparedPlan = undefined
    prepared.value = ''
  }
  async function preloadNext(v: HTMLVideoElement, end: number) {
    const next = nextPart.value,
      current = line.value
    if (
      !current ||
      !next ||
      !v.duration ||
      v.paused ||
      v.seeking ||
      waiting() ||
      document.hidden ||
      nextPhase >= 5
    )
      return
    const left = end - v.currentTime
    if (left > 180 || left < 1 || bufferLeft(v) < Math.min(14 * speed.value, left - 0.5)) return
    if (nextPhase === 0) {
      nextPhase = 1
      const key = generation
      const result = await select(current, next)
      if (key !== generation || nextPhase !== 1) return
      nextRoute = result
      nextPhase = 2
      if (!result) {
        nextPhase = 5
        return
      }
      if (result.episode.local) {
        nextPhase = 5
        prepared.value = '下一集已下载'
        return
      }
      prepared.value = '下一集线路已就绪'
    }
    if (left <= 60 && nextPhase === 2 && nextRoute) {
      nextPhase = 3
      const task = (nextLoad = new AbortController())
      const plan = await nextPlan(nextRoute.path, task.signal).catch(() => undefined)
      if (task.signal.aborted) return
      preparedPlan = plan
      nextPhase = plan ? 4 : 5
      if (plan) prepared.value = '下一集播放地址已就绪'
    }
    if (left <= 30 && nextPhase === 4 && preparedPlan && nextLoad) {
      nextPhase = 5
      const task = nextLoad
      try {
        await prepareNext(preparedPlan, task.signal)
        if (!task.signal.aborted) prepared.value = '下一集已预加载'
      } catch {
        if (!task.signal.aborted) prepared.value = ''
      }
    }
  }

  return { prepared, preloadNext, cancelNext, selectedNext: () => nextRoute }
}
