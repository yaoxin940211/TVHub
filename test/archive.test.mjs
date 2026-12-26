import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extract } from 'tar'
import { join } from 'node:path'
import { createTar, createZip, extractWindowsZip } from '../packaging/archive.mjs'

test('源码与便携包在不同系统解压时保留中文台标名', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tvhub-zip-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const name = '东方卫视.png'
  writeFileSync(join(dir, name), 'fixture')
  createZip(dir, 'example.zip', name)
  if (process.platform === 'win32') {
    const destination = join(dir, '中文 目录')
    extractWindowsZip(join(dir, 'example.zip'), destination)
    assert.equal(readFileSync(join(destination, name), 'utf8'), 'fixture')
  }
  const zip = readFileSync(join(dir, 'example.zip'))
  // Central directory for the single entry. Non-ASCII names require the UTF-8 flag.
  const index = zip.indexOf(Buffer.from([0x50, 0x4b, 1, 2]))
  assert(index >= 0)
  assert((zip.readUInt16LE(index + 8) & 0x0800) !== 0)
  assert.equal(zip.toString('utf8', index + 46, index + 46 + zip.readUInt16LE(index + 28)), name)
})

test('服务包可跨平台解压，保留中文台标和 Unix 启动脚本权限', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tvhub tar-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const source = join(dir, 'TVHub')
  const output = join(dir, 'unpacked')
  mkdirSync(source)
  mkdirSync(output)
  const file = join(dir, 'Server.tar.gz')
  writeFileSync(join(source, '东方卫视.png'), 'fixture')
  writeFileSync(join(source, 'start.sh'), '#!/bin/sh\n')
  chmodSync(join(source, 'start.sh'), 0o755)
  await createTar(dir, file, 'TVHub')
  await extract({ file, cwd: output, strict: true })
  assert.equal(readFileSync(join(output, 'TVHub', '东方卫视.png'), 'utf8'), 'fixture')
  if (process.platform !== 'win32') assert(statSync(join(output, 'TVHub', 'start.sh')).mode & 0o111)
})
