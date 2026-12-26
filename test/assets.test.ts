import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { listenOnLoopback } from './helpers/listen.ts'
import { get } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { brotliCompressSync, gzipSync, gunzipSync, brotliDecompressSync } from 'node:zlib'
import express from 'express'
import { installAssets, catalogJson } from '../src/assets.ts'

test('浏览器按能力获取压缩脚本，保留原始文件、Range 和无压缩的兼容路径', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tvhub-static-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8 }))
  const app = express()
  const path = '/assets/test-8cCbXF-x.js'
  const script = 'console.log("片库")\n'.repeat(300)
  await mkdir(join(root, 'assets'))
  const file = join(root, path)
  await writeFile(file, script)
  await writeFile(file + '.br', brotliCompressSync(script))
  await writeFile(file + '.gz', gzipSync(script))
  const fixture = { items: ['内容'.repeat(3000)] }
  app.get('/catalog', (_, res) => catalogJson(res, fixture))
  installAssets(app, root)
  const server = await listenOnLoopback(app)
  t.after(() => {
    server.close()
  })
  const addr = server.address()
  assert(addr && typeof addr === 'object')
  const base = 'http://127.0.0.1:' + addr.port
  async function read(headers: Record<string, string> = {}, url = path) {
    const req = get(base + url, { headers })
    const [res] = await once(req, 'response')
    const bytes: Buffer[] = []
    for await (const chunk of res) bytes.push(chunk)
    return { body: Buffer.concat(bytes), headers: res.headers, status: res.statusCode }
  }
  const plain = await read()
  assert.equal(plain.body.toString(), script)
  assert.match(plain.headers['cache-control'], /immutable/)
  for (const enc of ['br', 'gzip']) {
    const r = await read({ 'accept-encoding': enc })
    assert.match(r.headers['content-type'], /javascript/)
    assert.equal(r.headers['content-encoding'], enc)
    assert.equal(r.headers.vary, 'Accept-Encoding')
    assert.match(r.headers['cache-control'], /immutable/)
    assert.equal((enc === 'br' ? brotliDecompressSync(r.body) : gunzipSync(r.body)).toString(), script)
  }
  const range = await read({ range: 'bytes=0-6', 'accept-encoding': 'gzip' })
  assert.equal(range.status, 206)
  assert.equal(range.body.toString(), 'console')
  const data = await read({ 'accept-encoding': 'gzip' }, '/catalog')
  assert.equal(data.headers['content-encoding'], 'gzip')
  assert.deepEqual(JSON.parse(gunzipSync(data.body).toString()), fixture)
  assert.deepEqual(JSON.parse((await read({}, '/catalog')).body.toString()), fixture)
})
