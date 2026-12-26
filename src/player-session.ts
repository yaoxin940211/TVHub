// The document has one media session, even when a local video is opened
// from the download dialog on top of a film.
let release: (() => void) | undefined

export function mediaControls(
  media: Pick<HTMLVideoElement, 'currentTime'>,
  options: {
    title: string
    live: boolean
    canNext: boolean
    step: (direction: -1 | 1) => void
    seek: (time: number) => void
  },
  session: Pick<MediaSession, 'metadata' | 'setActionHandler'> = navigator.mediaSession,
) {
  release?.()
  if (!session) return
  const installed: MediaSessionAction[] = []
  function handle(action: MediaSessionAction, run: MediaSessionActionHandler) {
    try {
      session.setActionHandler(action, run)
      installed.push(action)
    } catch {
      // A browser may support only a subset of the media keys.
    }
  }
  if (typeof MediaMetadata !== 'undefined') {
    session.metadata = new MediaMetadata({ title: options.title, artist: 'TVHub' })
  }
  // Leave native play/pause handling intact for headphones and lock screens.
  if (options.live || options.canNext) handle('nexttrack', () => options.step(1))
  if (options.live) handle('previoustrack', () => options.step(-1))
  else {
    handle('seekbackward', (info) => options.seek(media.currentTime - (info.seekOffset || 10)))
    handle('seekforward', (info) => options.seek(media.currentTime + (info.seekOffset || 10)))
    handle('seekto', (info) => {
      if (info.seekTime !== undefined) options.seek(info.seekTime)
    })
  }
  function clear() {
    if (release !== clear) return
    release = undefined
    for (const action of installed) session.setActionHandler(action, null)
    session.metadata = null
  }
  release = clear
  return clear
}
