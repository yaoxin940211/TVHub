import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { test } from 'node:test'
import { Agent, fetch } from 'undici'
import { createMediaPorts, createOutboundPorts } from '../src/outbound-ports.ts'
import { listenOnLoopback } from './helpers/listen.ts'

test('出站端口段默认关闭，接受边界和单端口，拒绝无效配置', () => {
  assert.equal(createOutboundPorts(), undefined)
  assert.equal(createOutboundPorts('  '), undefined)
  const range = createOutboundPorts(' 1-65535 ')
  assert.equal(range?.first, 1)
  assert.equal(range?.last, 65535)
  assert.equal(createOutboundPorts('35000-35000')?.last, 35000)
  for (const value of ['0-9', '9-8', '80', '1-65536', '1.5-3', '1-3,5', '1-3abc'])
    assert.throws(() => createOutboundPorts(value), /TVHUB_OUTBOUND_PORT_RANGE/)
})

test('双出口默认关闭，两个端口段不得与对方或通用出站端口段重叠', () => {
  assert.equal(createMediaPorts(' '), undefined)
  const general = createOutboundPorts('5000-5999')
  const ranges = createMediaPorts('35000-35999, 36000-36999', general)
  assert.equal(ranges?.primary.last, 35999)
  assert.equal(ranges?.fallback.first, 36000)
  for (const value of ['1-2', '1-2,', '1-2,3-4,5-6', '3-9,1-3', '1-5,2-4', '1-2,5999-6000', '1-2,0-3'])
    assert.throws(() => createMediaPorts(value, general), /TVHUB_MEDIA_PORT_RANGES/)
})

test('多个连接池并发请求都使用段内源端口，冲突时换端口，耗尽后不回退', async (t) => {
  const seen: number[] = []
  const server = await listenOnLoopback((req, res) => {
    seen.push(req.socket.remotePort!)
    res.end(String(req.socket.remotePort))
  })
  const agents: Agent[] = []
  t.after(async () => {
    await Promise.all(agents.map((agent) => agent.destroy()))
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = 'http://media.test:' + address.port + '/'
  const first = randomInt(35000, 48000)
  const last = first + 31
  const range = createOutboundPorts(first + '-' + last)!
  function request(ports = range) {
    const dispatcher = new Agent({
      connect: ports.connect({
        timeout: 2000,
        lookup(_host, options, cb) {
          if (options.all) cb(null, [{ address: '127.0.0.1', family: 4 }])
          else cb(null, '127.0.0.1', 4)
        },
      }),
    })
    agents.push(dispatcher)
    return fetch(url, { dispatcher }).then(async (response) => Number(await response.text()))
  }
  const results = await Promise.all([request(), request(), request()])
  assert.equal(new Set(results).size, 3)
  assert.ok(results.every((port) => port >= first && port <= last))

  // 模拟其他进程已占用端口，用独立分配器向同一目标建连。
  const occupied = Math.min(...results)
  const retry = await request(createOutboundPorts(occupied + '-' + last))
  assert.ok(retry > occupied && retry <= last && !results.includes(retry))
  await assert.rejects(request(createOutboundPorts(occupied + '-' + occupied)), (error: Error) =>
    /出站端口段.*无可用端口/.test(String(error.cause)),
  )
  assert.equal(seen.length, 4)
})

test('HTTPS 握手使用段内端口，握手失败不换端口重试', async (t) => {
  const seen: number[] = []
  const server = await listenOnLoopback((_req, res) => res.end())
  server.on('connection', (socket) => {
    seen.push(socket.remotePort!)
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
  })
  const first = randomInt(35000, 48000)
  const last = first + 31
  const dispatcher = new Agent({
    connect: createOutboundPorts(first + '-' + last)!.connect({ timeout: 2000 }),
  })
  t.after(async () => {
    await dispatcher.destroy()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await assert.rejects(fetch('https://127.0.0.1:' + address.port + '/', { dispatcher }), /fetch failed/)
  assert.equal(seen.length, 1)
  assert.ok(seen[0] >= first && seen[0] <= last)
})
