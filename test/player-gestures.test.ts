import { test } from 'node:test'
import assert from 'node:assert/strict'
import { playerGestures } from '../src/player-gestures.ts'

function surface(live = false, rotated = false, expanded = true) {
  const calls: unknown[] = []
  const rect = { left: 0, top: 0, width: 400, height: 800 }
  const currentTarget = { getBoundingClientRect: () => rect }
  function point(clientX: number, clientY: number, timeStamp = 0, pointerId = 1) {
    return {
      clientX,
      clientY,
      timeStamp,
      currentTarget,
      pointerId,
      pointerType: 'touch',
      isPrimary: true,
    } as unknown as PointerEvent
  }
  const gestures = playerGestures({
    live,
    expanded: () => expanded,
    rotated: () => rotated,
    volume: () => 0.5,
    position: () => 30,
    duration: () => 240,
    adjust: (level) => calls.push(['音量', level]),
    preview: (delta, from) => calls.push(['预览', from + delta]),
    commit: (cancel) => calls.push(cancel ? '取消' : '跳转'),
    skip: (dir) => calls.push(['跳过', dir]),
    toggle: () => calls.push('播放'),
    fullscreen: () => calls.push('全屏'),
    tap: () => calls.push('控制栏'),
  })
  function tap(x: number, y: number, at: number) {
    const e = point(x, y, at)
    gestures.events.pointerdown(e)
    gestures.events.pointerup(e)
    gestures.events.click({ detail: 1 } as MouseEvent)
  }
  return { ...gestures.events, point, calls, tap, cancel: gestures.cancel }
}

test('横滑按起点预览，松开只跳一次，系统取消或切换视频时放弃跳转', () => {
  const s = surface()
  s.pointerdown(s.point(100, 400))
  s.pointermove(s.point(150, 400))
  s.pointermove(s.point(200, 400))
  s.pointermove(s.point(220, 400, 0, 2))
  assert.deepEqual(
    [...s.calls],
    [
      ['预览', 45],
      ['预览', 60],
    ],
  )
  s.pointerup(s.point(200, 400))
  s.pointerup(s.point(200, 400))
  assert.equal(s.calls.at(-1), '跳转')
  for (const cancel of [s.pointercancel, s.cancel]) {
    s.pointerdown(s.point(300, 400))
    s.pointermove(s.point(250, 400))
    cancel()
    s.pointerup(s.point(250, 400))
    assert.equal(s.calls.at(-1), '取消')
  }
  assert.equal(s.calls.filter((c) => c === '跳转').length, 1)
})

test('锁定竖屏时沿画面横滑快进、竖滑调音量，窗口上下滑和直播横滑不操作播放器', () => {
  const s = surface(false, true)
  s.pointerdown(s.point(200, 200))
  s.pointermove(s.point(200, 400))
  s.pointerup(s.point(200, 400))
  s.pointerdown(s.point(200, 200))
  s.pointermove(s.point(300, 200))
  s.pointerup(s.point(300, 200))
  assert.deepEqual(s.calls, [['预览', 60], '跳转', ['音量', 0.875]])
  const live = surface(true, false, false)
  for (const to of [live.point(140, 300), live.point(100, 240)]) {
    live.pointerdown(live.point(100, 300))
    live.pointermove(to)
    live.pointerup(to)
  }
  assert.deepEqual(live.calls, [])
})

test('触屏单击只显隐控制栏，同一区域双击一次，合成点击不会额外暂停', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const s = surface(false, true)
  for (const y of [100, 400, 700]) {
    s.tap(200, y, 100)
    s.tap(200, y, 250)
  }
  s.tap(200, 100, 500)
  s.tap(200, 700, 520)
  s.tap(200, 700, 900)
  t.mock.timers.tick(1000)
  assert.deepEqual(s.calls, [
    '控制栏',
    ['跳过', -1],
    '控制栏',
    '播放',
    '控制栏',
    ['跳过', 1],
    '控制栏',
    '控制栏',
    '控制栏',
  ])
})

test('鼠标双击全屏不触发单击，退出组件会取消待处理的单击', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const s = surface()
  const click = { detail: 1 } as MouseEvent
  s.click(click)
  t.mock.timers.tick(120)
  s.click({ detail: 2 } as MouseEvent)
  t.mock.timers.tick(400)
  assert.deepEqual(s.calls, ['全屏'])
  s.click(click)
  t.mock.timers.tick(400)
  s.click(click)
  s.cancel()
  t.mock.timers.tick(400)
  assert.deepEqual(s.calls, ['全屏', '播放'])
})
