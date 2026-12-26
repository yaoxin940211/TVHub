import { rm } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import express from 'express'
import { randomBytes } from 'node:crypto'

test('隔离库中的登录、改密、会话失效与登出', async () => {
  const root = process.cwd()
  const dir = mkdtempSync(join(tmpdir(), 'tvhub-test-'))
  process.chdir(dir)
  const { installAuth } = await import('../src/auth.ts')
  const { db } = await import('../src/library.ts')
  const app = express()
  installAuth(app)
  app.get('/api/admin', (_req, res) => res.json({ ok: true }))
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const addr = server.address()
    assert(addr && typeof addr !== 'string')
    const base = 'http://127.0.0.1:' + addr.port + '/api/admin'
    const path = 'data/initial-admin.txt'
    const current = readFileSync(path, 'utf8').split('\n')[1].split(' ')[1]
    let cookie = ''
    const post = (action: string, body: object) =>
      fetch(base + '/' + action, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-TVHub': '1', cookie },
        body: JSON.stringify(body),
      })
    const login = async (password: string) => {
      const r = await post('login', { username: 'admin', password })
      assert.equal(r.status, 200)
      cookie = r.headers.get('set-cookie')!.split(';')[0]
    }
    const status = async () => (await fetch(base, { headers: { cookie } })).status
    assert.equal(await status(), 401)
    assert.equal((await fetch(base + '/login', { method: 'POST' })).status, 403)
    await login(current)
    assert.equal(await status(), 200)
    const password = randomBytes(20).toString('hex')
    assert.equal((await post('password', { current, password })).status, 200)
    assert(!existsSync(path))
    assert.equal(await status(), 401)
    assert.equal((await post('login', { username: 'admin', password: current })).status, 401)
    await login(password)
    await post('logout', {})
    assert.equal(await status(), 401)
  } finally {
    server.close()
    db.close()
    process.chdir(root)
    await rm(dir, { force: true, recursive: true, maxRetries: 8, retryDelay: 125 })
  }
})
