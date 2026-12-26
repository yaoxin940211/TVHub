import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createZip } from '../packaging/zip.mjs'

test('源码与便携包在不同系统解压时保留中文台标名', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tvhub-zip-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const name = '东方卫视.png'
  writeFileSync(join(dir, name), 'fixture')
  createZip(dir, 'example.zip', name)
  const zip = readFileSync(join(dir, 'example.zip'))
  // Central directory for the single entry. Non-ASCII names require the UTF-8 flag.
  const index = zip.indexOf(Buffer.from([0x50, 0x4b, 1, 2]))
  assert(index >= 0)
  assert((zip.readUInt16LE(index + 8) & 0x0800) !== 0)
  assert.equal(zip.toString('utf8', index + 46, index + 46 + zip.readUInt16LE(index + 28)), name)
})
