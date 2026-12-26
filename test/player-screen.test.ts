import { test } from 'node:test'
import assert from 'node:assert/strict'
import { playerScreen, controlTimeout } from '../src/player-screen.ts'

function player() {
  const calls: string[] = []
  const orientation = {
    async lock(mode: string) {
      calls.push(mode)
    },
    unlock() {
      calls.push('unlock')
    },
  }
  const doc = {
    defaultView: { screen: { orientation } },
    fullscreenElement: null as HTMLElement | null,
    async exitFullscreen() {
      this.fullscreenElement = null
    },
  }
  const el = {
    ownerDocument: doc,
    async requestFullscreen() {
      doc.fullscreenElement = el
    },
  } as unknown as HTMLElement
  return { ...playerScreen(() => el), el, doc, orientation, calls }
}

test('手机拒绝方向锁时仍保持横屏布局，系统退出全屏时恢复', async () => {
  const p = player()
  p.orientation.lock = async () => {
    throw Error('竖屏锁定')
  }
  await p.landscape()
  assert.equal(p.expanded.value, true)
  assert.equal(p.doc.fullscreenElement, p.el)
  await p.doc.exitFullscreen()
  p.fullscreenChanged()
  assert.equal(p.expanded.value, false)
  assert.deepEqual(p.calls, [])
})

test('浏览器拒绝全屏时仍可进入和退出网页横屏', async () => {
  const p = player()
  p.el.requestFullscreen = async () => {
    throw Error('不支持全屏')
  }
  await p.landscape()
  assert.equal(p.expanded.value, true)
  assert.equal(p.doc.fullscreenElement, null)
  await p.landscape()
  assert.equal(p.expanded.value, false)
  assert.deepEqual(p.calls, [])
})

test('选择网页全屏时不申请系统全屏或方向锁', async () => {
  const p = player()
  await p.landscape(true)
  assert.equal(p.expanded.value, true)
  assert.equal(p.doc.fullscreenElement, null)
  await p.landscape()
  assert.equal(p.expanded.value, false)
  assert.deepEqual(p.calls, [])
})

test('快速退出时即使原生全屏请求稍后才完成也会恢复窗口', async () => {
  const p = player()
  p.el.requestFullscreen = async () => {
    await Promise.resolve()
    p.doc.fullscreenElement = p.el
  }
  const entering = p.landscape()
  p.leave()
  await entering
  assert.equal(p.expanded.value, false)
  assert.equal(p.doc.fullscreenElement, null)
  assert.deepEqual(p.calls, [])
})

test('退出全屏释放方向锁，重复退出不影响其他全屏元素', async () => {
  const p = player()
  await p.landscape()
  assert.deepEqual(p.calls, ['landscape'])
  p.leave()
  assert.equal(p.doc.fullscreenElement, null)
  const other = {} as HTMLElement
  p.doc.fullscreenElement = other
  p.leave()
  assert.equal(p.doc.fullscreenElement, other)
  assert.deepEqual(p.calls, ['landscape', 'unlock'])
})

test('全屏静止三秒隐藏控制栏和鼠标，移动后重新计时，退出取消隐藏', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let count = 0
  const controls = controlTimeout(() => count++)
  controls.reset()
  t.mock.timers.tick(2500)
  controls.reset()
  t.mock.timers.tick(2999)
  assert.equal(count, 0)
  t.mock.timers.tick(1)
  assert.equal(count, 1)
  controls.reset()
  controls.cancel()
  t.mock.timers.tick(3000)
  assert.equal(count, 1)
})
