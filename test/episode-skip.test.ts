import test from 'node:test'
import assert from 'node:assert/strict'
import { useEpisodeSkip, validSkip } from '../src/playback/episode-skip.ts'

const settings = { intro: 90, outro: 120 }
const video = {
  duration: 2700,
  currentTime: 2576,
  playbackRate: 1,
  paused: false,
  seeking: false,
}

test('默认关闭跳过，拒绝损坏的设置，时长未知或短集片头片尾重叠时不跳', () => {
  for (const initial of [undefined, { intro: -1, outro: 12 }, { intro: 2.5, outro: 3 }]) {
    const skip = useEpisodeSkip(initial)
    assert.deepEqual(skip.settings.value, { intro: 0, outro: 0 })
    assert.equal(skip.startAt(2700), 0)
    assert.equal(skip.endAt(2700), 2700)
  }
  const skip = useEpisodeSkip(settings)
  for (const duration of [NaN, Infinity, 0, 60, 210, 210.2]) {
    assert.equal(validSkip(settings, duration), false)
    assert.equal(skip.startAt(duration), 0)
    assert.equal(skip.endAt(duration), duration)
  }
})

test('仅新开一集跳片头，断点和换线优先，手动回看片头不重复跳过', () => {
  const skip = useEpisodeSkip(settings)
  assert.equal(skip.startAt(2700), 90)
  assert.equal(skip.skipped.value, 90)
  skip.update({ ...video, currentTime: 96 }, true)
  assert.equal(skip.skipped.value, 0)
  for (const at of [0, 0.5, 42, 750, 2610, 2699.5]) {
    skip.reset(false)
    assert.equal(skip.startAt(2700, at), at)
    assert.equal(skip.skipped.value, 0)
  }
  assert.equal(skip.update({ ...video, currentTime: 2611 }, true), false)
  skip.reset(false)
  skip.startAt(2700)
  skip.seek(30, 2700)
  assert.equal(skip.skipped.value, 0)
  assert.equal(skip.update({ ...video, currentTime: 31 }, true), false)
})

test('倒计时按实际倍速，暂停和拖动不切集，最后一集保留片尾', () => {
  const skip = useEpisodeSkip(settings)
  assert.equal(skip.endAt(2700), 2580)
  for (const playbackRate of [0.5, 1, 2]) {
    const v = { ...video, playbackRate, currentTime: 2580 - 4.8 * playbackRate }
    assert.equal(skip.update(v, true), false)
    assert.equal(skip.countdown.value, 5)
    assert.equal(skip.update({ ...v, currentTime: 2580 - 5.1 * playbackRate }, true), false)
    assert.equal(skip.countdown.value, 0)
  }
  const reached = { ...video, currentTime: 2580.1 }
  assert.equal(skip.update({ ...reached, paused: true }, true), false)
  assert.equal(skip.update({ ...reached, seeking: true }, true), false)
  assert.equal(skip.update(video, false), false)
  assert.equal(skip.countdown.value, 0)
  assert.equal(skip.update(reached, false), false)
  assert.equal(skip.update(reached, true), true)
})

test('取消倒计时或手动进入片尾后保留本集片尾，换线仍有效，新一集恢复', () => {
  for (const action of ['取消', '拖动']) {
    const skip = useEpisodeSkip(settings)
    skip.update(video, true)
    assert.equal(skip.countdown.value, 4)
    if (action === '取消') skip.keepCredits()
    else skip.seek(2600, 2700)
    assert.equal(skip.countdown.value, 0)
    skip.reset(true)
    assert.equal(skip.endAt(2700), 2700)
    assert.equal(skip.update({ ...video, currentTime: 2601 }, true), false)
    skip.reset(false)
    assert.equal(skip.endAt(2700), 2580)
    assert.equal(skip.update({ ...video, currentTime: 2581 }, true), true)
  }
})

test('按片尾剩余时长适配不同时长的集数，在片尾标记不会立即切集', () => {
  const skip = useEpisodeSkip()
  skip.apply({ intro: 0, outro: 124 }, video)
  assert.equal(skip.update(video, true), false)
  assert.equal(skip.endAt(2700), 2700)
  skip.reset(false)
  assert.equal(skip.endAt(2650), 2526)
  assert.equal(skip.startAt(2650), 0)
  skip.apply({ intro: 90, outro: 0 }, video)
  assert.equal(skip.endAt(2700), 2700)
  assert.equal(skip.startAt(2700), 90)
})
