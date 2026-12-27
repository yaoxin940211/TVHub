import { historyList, save, saveRemote, viewer } from '../vod-client'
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
}
