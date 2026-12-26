import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mediaControls } from '../src/player-session.ts'

test('系统媒体键由最近播放的视频接管，关闭旧播放器不影响新播放器', () => {
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler>()
  const session = {
    metadata: null,
    setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
      if (action === 'seekforward') throw new Error('不支持该操作')
      if (handler) handlers.set(action, handler)
      else handlers.delete(action)
    },
  }
  const video = { currentTime: 30 }
  const log: number[] = []
  const film = {
    title: '影片',
    live: false,
    canNext: true,
    step: (n: number) => log.push(n),
    seek: (n: number) => log.push(n),
  }
  const previous = mediaControls(video, film, session)
  assert.deepEqual([...handlers.keys()], ['nexttrack', 'seekbackward', 'seekto'])
  handlers.get('seekbackward')!({ action: 'seekbackward' })
  video.currentTime = 50
  handlers.get('seekbackward')!({ action: 'seekbackward', seekOffset: 5 })
  handlers.get('seekto')!({ action: 'seekto', seekTime: 0 })
  handlers.get('nexttrack')!({ action: 'nexttrack' })
  assert.deepEqual(log, [20, 45, 0, 1])

  const local = mediaControls(video, { ...film, canNext: false }, session)
  previous?.()
  assert.deepEqual([...handlers.keys()], ['seekbackward', 'seekto'])
  const live = mediaControls(video, { ...film, live: true, canNext: false }, session)
  local?.()
  assert.deepEqual([...handlers.keys()], ['nexttrack', 'previoustrack'])
  handlers.get('previoustrack')!({ action: 'previoustrack' })
  assert.equal(log.at(-1), -1)
  live?.()
  assert.equal(handlers.size, 0)
  assert.equal(session.metadata, null)
})
