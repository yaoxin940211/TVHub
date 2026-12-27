import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  usesMobileControls,
  playerKey,
  soundControl,
  stagePoint,
  timelineRatio,
  gestureAxis,
  seekTarget,
  wheelSteps,
} from '../src/player-input.ts'

test('手机横竖屏使用相同控件，鼠标操作的触屏电脑保留桌面控件', () => {
  assert.equal(usesMobileControls('Windows NT 10.0', false, true), false)
  assert.equal(usesMobileControls('Windows NT 10.0', true, true), false)
  assert.equal(usesMobileControls('iPhone', false, true), true)
  assert.equal(usesMobileControls('Android Mobile', true, false), true)
  assert.equal(usesMobileControls('Mozilla/5.0', true, false), true)
})

test('直播与点播上下键只调音量，直播左右换台，点播左右快退快进', () => {
  for (const live of [true, false]) {
    assert.equal(playerKey({ key: 'ArrowUp' }, live), 'louder')
    assert.equal(playerKey({ key: 'ArrowDown', repeat: true }, live), 'quieter')
    assert.equal(playerKey({ key: 'ArrowLeft' }, live), live ? 'previous' : 'rewind')
    assert.equal(playerKey({ key: 'ArrowRight' }, live), live ? 'next' : 'forward')
  }
  assert.equal(playerKey({ key: 'ChannelUp' }, true), 'next')
  assert.equal(playerKey({ key: 'PageUp' }, true), 'previous')
  assert.equal(playerKey({ key: 'PageUp' }, false), undefined)
  assert.equal(playerKey({ key: 'MediaPlayPause' }, true), 'toggle')
  assert.equal(playerKey({ key: 'Enter' }, false), 'toggle')
  assert.equal(playerKey({ key: 'L' }, true), undefined)
  assert.equal(playerKey({ key: 'L' }, false), 'forward')
})

test('快捷键避开输入法、组合键和已处理事件，长按不会反复暂停、静音、切台或全屏', () => {
  for (const field of ['altKey', 'metaKey', 'ctrlKey', 'shiftKey', 'defaultPrevented', 'isComposing'])
    assert.equal(playerKey({ key: 'ArrowDown', [field]: true }, true), undefined)
  for (const key of [' ', 'k', 'm', 'f', 'Enter', 'ArrowRight'])
    assert.equal(playerKey({ key, repeat: true }, true), 'ignore')
  assert.equal(playerKey({ key: 'ArrowRight', repeat: true }, false), 'forward')
  assert.equal(playerKey({ key: '?', shiftKey: true }, false), 'help')
})

test('调音量按百分之五递增并解除静音，限制在 0 到 100%，零音量取消静音时恢复', () => {
  const v = { volume: 0.65, muted: true }
  const sound = soundControl()
  assert.equal(sound.step(v, 1), true)
  assert.deepEqual(v, { volume: 0.7, muted: false })
  for (let i = 0; i < 20; i++) sound.step(v, 1)
  assert.equal(v.volume, 1)
  sound.set(v, 0.43)
  sound.toggle(v)
  assert.equal(v.muted, true)
  sound.step(v, -1)
  assert.deepEqual(v, { volume: 0.38, muted: false })
  sound.set(v, 0)
  assert.deepEqual(v, { volume: 0, muted: true })
  sound.toggle(v)
  assert.deepEqual(v, { volume: 0.38, muted: false })
  for (let i = 0; i < 20; i++) sound.step(v, -1)
  assert.deepEqual(v, { volume: 0, muted: true })
})

test('系统接管音量时不误报调整成功，仍能手动解除静音', () => {
  for (const throws of [false, true]) {
    const v = {
      get volume() {
        return 1
      },
      set volume(value: number) {
        if (throws) throw new Error('只读')
      },
      muted: true,
    }
    const sound = soundControl()
    assert.equal(sound.step(v, -1), false)
    assert.equal(v.muted, true)
    sound.toggle(v)
    assert.equal(v.muted, false)
  }
})

test('手机锁定竖屏时手势方向随画面旋转，窗口内上下滑保留页面滚动', () => {
  const rect = { left: 10, top: 20, width: 360, height: 720 }
  assert.deepEqual(stagePoint(rect, 100, 560, false), { x: 0.25, y: 0.75 })
  assert.deepEqual(stagePoint(rect, 100, 560, true), { x: 0.75, y: 0.75 })
  assert.equal(gestureAxis(3, 4, true, false), undefined)
  assert.equal(gestureAxis(44, 8, true, false), 'seek')
  assert.equal(gestureAxis(44, 8, true, true), 'cancel')
  assert.equal(gestureAxis(4, 25, false, false), 'cancel')
  assert.equal(gestureAxis(4, 25, true, false), 'volume')
})

test('连续跳转累加到当前位置，不能越界或向无效时长跳转', () => {
  assert.equal(seekTarget(5, -10, 120), 0)
  assert.equal(seekTarget(119, 10, 120), 120)
  assert.equal(seekTarget(50, 10, Infinity), undefined)
  assert.equal(seekTarget(50, 10, 0), undefined)
  assert.equal(seekTarget(50, 10, 120), 60)
})

test('选集、定位、倍速键只在对应场景生效', () => {
  for (const live of [true, false]) {
    assert.equal(playerKey({ key: 'P' }, live), 'list')
    assert.equal(playerKey({ key: 'w' }, live), 'web')
    assert.equal(playerKey({ key: 'Escape' }, live), 'escape')
    assert.equal(playerKey({ key: 'm' }, live), 'mute')
    assert.equal(playerKey({ key: 'MediaPlay' }, live), 'play')
    assert.equal(playerKey({ key: 'MediaPause' }, live), 'pause')
  }
  for (const [key, action] of Object.entries({
    0: 'percent',
    9: 'percent',
    Home: 'start',
    '[': 'slower',
    ']': 'faster',
    j: 'rewind',
  })) {
    assert.equal(playerKey({ key }, false), action)
    assert.equal(playerKey({ key }, true), undefined)
  }
  assert.equal(playerKey({ key: '1', repeat: true }, false), 'ignore')
  assert.equal(playerKey({ key: 'constructor' }, false), undefined)
})

test('触摸板小幅滚动会累积，换向或停顿会清空，鼠标滚轮每次只调一格', () => {
  const steps = wheelSteps()
  for (let i = 0; i < 9; i++) assert.equal(steps(4, 0, i * 10), 0)
  assert.equal(steps(4, 0, 90), -1)
  assert.equal(steps(-120, 0, 100), 1)
  assert.equal(steps(30, 0, 120), 0)
  assert.equal(steps(-15, 0, 130), 0)
  assert.equal(steps(-25, 0, 150), 1)
  assert.equal(steps(25, 0, 180), 0)
  assert.equal(steps(20, 0, 540), 0)
  assert.equal(steps(3, 1, 570), -1)
  assert.equal(steps(-1, 2, 580), 1)
})

test('锁定竖屏后进度条沿画面横轴定位，拖出两端会在起点和终点停下', () => {
  const bar = { left: 30, top: 20, width: 30, height: 720 }
  assert.equal(timelineRatio(bar, 45, 560, true), 0.75)
  assert.equal(timelineRatio(bar, 45, 1700, true), 1)
  assert.equal(timelineRatio(bar, 45, 0, true), 0)
  assert.equal(timelineRatio({ ...bar, width: 720, height: 30 }, 210, 35, false), 0.25)
})
