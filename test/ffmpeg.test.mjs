import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ensureFFmpeg, runtime } from '../packaging/ffmpeg.mjs'

test('下载校验失败时保留原文件、清理临时目录，并允许重试', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tvhub ffmpeg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const old = join(dir, 'ffprobe.exe')
  writeFileSync(old, 'old')
  await assert.rejects(ensureFFmpeg(dir, (file) => writeFileSync(file, 'invalid')), /SHA-256/)
  await assert.rejects(ensureFFmpeg(dir, async () => { throw Error('offline') }), /offline/)
  assert.deepEqual(readdirSync(dir), ['ffprobe.exe'])
  assert.equal(readFileSync(old, 'utf8'), 'old')
})

test('Windows x64 离线复用已校验的同版本运行时', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, async () => {
  await ensureFFmpeg(runtime, () => assert.fail('不应重复下载'))
  const versions = ['ffmpeg.exe', 'ffprobe.exe'].map((name) =>
    execFileSync(join(runtime, name), ['-version'], { encoding: 'utf8', windowsHide: true }).split(/\s+/)[2],
  )
  assert.ok(versions[0])
  assert.equal(versions[0], versions[1])
})
