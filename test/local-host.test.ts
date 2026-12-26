import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clientAccess } from '../src/local-host.ts'

const lan = [{ address: '10.0.3.42', cidr: '10.0.3.42/23' }]
const access = (host: string | undefined, remote: string, destination = lan[0].address) =>
  clientAccess(host, remote, destination, lan)

test('本机和同网段设备可共用域名，只有回环连接有本机权限', () => {
  assert.equal(access('tvhub.home', '127.0.0.1', '127.0.0.1'), 'local')
  assert.equal(access('TVHub.Home', '10.0.2.5'), 'lan')
  assert.equal(access('tvhub.home', '10.0.3.42'), 'lan')
  assert.equal(access('tvhub.home', '10.0.4.5'), undefined)
  assert.equal(access('tvhub.home', '10.0.2.5', '192.168.1.1'), undefined)
  assert.equal(access('tvhub.home', '203.0.113.10'), undefined)
  assert.equal(access('tvhub.home.invalid', '10.0.2.5'), undefined)
  assert.equal(access(undefined, '127.0.0.1'), undefined)
})

test('保留原有的 IP 和 localhost 访问限制', () => {
  assert.equal(access('localhost', '127.0.0.1'), 'local')
  assert.equal(access('127.0.0.1', '127.0.0.1'), 'local')
  assert.equal(access('localhost', '10.0.3.5'), undefined)
  assert.equal(access('127.0.0.1', '10.0.3.5'), undefined)
  assert.equal(access('10.0.3.42', '10.0.3.5'), 'lan')
  assert.equal(access('10.0.3.42', '203.0.113.10'), undefined)
})
