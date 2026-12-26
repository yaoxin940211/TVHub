import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listenOnLoopback } from './helpers/listen.ts'
import express from 'express'
import pkg from '../package.json' with { type: 'json' }
import { createUpdateChecker, installUpgrade, newerStable } from '../src/updates.ts'

const releases = 'https://github.com/yaoxin940211/TVHub/releases'

test('按数字比较版本，预发布版可升级到同版本号的稳定版', () => {
  assert.equal(newerStable('v1.1.9', 'v1.1.10'), true)
  assert.equal(newerStable('v1.9.9', 'v1.10.0'), true)
  assert.equal(newerStable('v2.0.0', 'v1.99.99'), false)
  assert.equal(newerStable('v1.1.1', 'v1.1.1'), false)
  assert.equal(newerStable('v1.1.1-rc.1', 'v1.1.1'), true)
  assert.equal(newerStable('v1.1.2-beta', 'v1.1.1'), false)
})

test('并发检查只请求一次，手动检查可刷新缓存，查询失败保留上次发现的更新', async () => {
  let calls = 0
  const checker = createUpdateChecker(async (url, options) => {
    calls++
    assert.equal(url, releases + '/latest')
    assert.equal(options?.method, 'HEAD')
    assert.equal(options?.redirect, 'manual')
    if (calls === 2) throw Error('offline')
    return Response.redirect(releases + '/tag/v' + (calls === 1 ? '99.0.0' : '0.0.0'))
  })
  assert.equal(checker.status.current, 'v' + pkg.version)
  assert.equal(calls, 0)
  await Promise.all([checker.check(), checker.check()])
  assert.equal(calls, 1)
  const { checkedAt } = checker.status
  assert.ok(checkedAt > 0)
  assert.equal(checker.status.available, true)
  const failed = await checker.check()
  assert.equal(failed.failed, true)
  assert.equal(failed.latest, 'v99.0.0')
  assert.equal(failed.checkedAt, checkedAt)
  assert.equal(failed.available, true)
  const recovered = await checker.check()
  assert.equal(recovered.failed, false)
  assert.equal(recovered.available, false)
  assert.equal(calls, 3)
})

test('忽略预发布、非本仓库的跳转和异常响应', async () => {
  for (const response of [
    Response.redirect(releases + '/tag/v1.2.0-rc.1'),
    Response.redirect('https://example.org/tag/v9.9.9'),
    Response.redirect(releases + '/tag/v2.0.0/extra'),
    new Response(null, { status: 503 }),
  ]) {
    const result = await createUpdateChecker(async () => response).check()
    assert.equal(result.failed, true)
    assert.equal(result.available, false)
    assert.equal(result.checkedAt, 0)
  }
})

test('一键升级仅接受本机便携版已确认的新版本，准备失败允许重试，准备完成后才停服', async (t) => {
  const status = createUpdateChecker().status
  const app = express()
  app.use(express.json(), (req, res, next) => {
    res.locals.local = !req.get('test-lan')
    next()
  })
  let stops = 0
  let ready!: () => void
  let failed!: () => void
  const preparing = installUpgrade(
    app,
    status,
    () => stops++,
    (tag, onReady, onFailure) => {
      assert.equal(tag, 'v9.0.0')
      ready = onReady
      failed = onFailure
    },
  )
  const server = await listenOnLoopback(app)
  t.after(() => {
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const post = async (version = 'v9.0.0', lan = false) => {
    const response = await fetch('http://127.0.0.1:' + addr.port + '/api/admin/upgrade', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'test-lan': lan ? '1' : '' },
      body: JSON.stringify({ version }),
    })
    return response.status
  }
  status.portable = false
  assert.equal(await post(), 403)
  status.portable = true
  assert.equal(await post(), 409)
  status.available = true
  status.latest = 'v9.0.0'
  assert.equal(await post(undefined, true), 403)
  assert.equal(await post('v8.0.0'), 409)
  status.failed = true
  assert.equal(await post(), 409)
  status.failed = false
  assert.equal(await post(), 202)
  assert.equal(preparing(), true)
  assert.equal(await post(), 409)
  failed()
  assert.equal(preparing(), false)
  assert.equal(await post(), 202)
  assert.equal(stops, 0)
  ready()
  assert.equal(stops, 1)
})
