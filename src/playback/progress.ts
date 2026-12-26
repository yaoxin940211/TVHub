import { historyList, save, saveRemote, viewer, syncWarning } from '../vod-client'
import type { Part, Source } from '../shared/vod'

export function recordProgress(
  id: string,
  movie: boolean,
  line: Source,
  part: Part,
  v: HTMLVideoElement,
  finished: boolean,
) {
  const list = historyList()
  // Closing a paused tab must not overwrite newer progress from another device.
  const previous = list[id]
  if (
    viewer.value &&
    v.paused &&
    !finished &&
    !syncWarning.value &&
    previous?.route === line.id &&
    previous.label === part.label &&
    previous.time === v.currentTime
  )
    return
  list[id] = {
    route: line.id,
    episode: viewer.value && movie ? 'main' : part.key,
    label: part.label,
    time: finished ? 0 : v.currentTime,
    duration: v.duration,
    at: Date.now(),
  }
  if (viewer.value) saveRemote(id, list[id], finished)
  else
    save(
      'history',
      Object.fromEntries(
        Object.entries(list)
          .sort((a, b) => b[1].at - a[1].at)
          .slice(0, 100),
      ),
    )
  return true
}
