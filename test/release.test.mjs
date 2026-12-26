import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { temporaryDirectory } from './helpers/workspace.ts'
import { unixTarget } from '../packaging/unix.mjs'
import { editions, releasePlan, verifyArchives, verifyManifest } from '../packaging/release.mjs'

test('便携版使用目标平台的命名和启动脚本，拒绝未支持的处理器', () => {
  assert.deepEqual(unixTarget('darwin', 'arm64'), { edition: 'macOS-arm64-Lite', launcher: 'start.command' })
  assert.deepEqual(unixTarget('linux', 'x64'), { edition: 'Linux-x64-Lite', launcher: 'start.sh' })
  assert.throws(() => unixTarget('linux', 'arm'))
  assert.throws(() => unixTarget('win32', 'x64'))
  assert.deepEqual(
    new Set(editions),
    new Set([
      'Windows-x64-Lite.zip',
      'Windows-x64-Updater.zip',
      'Source.zip',
      'Server.tar.gz',
      'Linux-arm64-Lite.tar.gz',
      'Linux-x64-Lite.tar.gz',
      'macOS-arm64-Lite.tar.gz',
      'macOS-x64-Lite.tar.gz',
    ]),
  )
})

test('预发布、旧版本及重复标签不能替换最新稳定版', () => {
  const releases = [
    { tagName: 'v1.10.0' },
    { tagName: 'v2.0.0', isDraft: true },
    { tagName: 'v3.0.0-rc.1', isPrerelease: true },
  ]
  assert.deepEqual(releasePlan('v1.11.0', releases), { prerelease: false, latest: true })
  assert.deepEqual(releasePlan('v1.9.9', releases), { prerelease: false, latest: false })
  assert.deepEqual(releasePlan('v1.12.0-rc.1', releases), { prerelease: true, latest: false })
  assert.equal(releasePlan('v1.0.0', []).latest, true)
  for (const tag of ['v1.10.0', 'v2.0.0', 'v3.0.0-rc.1', 'v1.11.1/foo', 'latest'])
    assert.throws(() => releasePlan(tag, releases))
})

test('发布前仅接受完整附件，拒绝错误校验值、改写文件名和私人包', async (t) => {
  const dir = temporaryDirectory(t)
  const version = 'v1.2.0-rc.1'
  for (const [i, edition] of editions.entries()) {
    const name = 'TVHub-' + version + '-' + edition
    const digest = createHash('sha256').update(name).digest('hex')
    writeFileSync(join(dir, name), name)
    writeFileSync(join(dir, name + '.sha256'), digest + '  ' + name + (i % 2 ? '\n' : '\r\n'))
  }
  assert.equal((await verifyArchives(dir, version)).length, 16)
  const extra = join(dir, 'TVHub-' + version + '-Windows-x64-Full.zip')
  writeFileSync(extra, 'private')
  await assert.rejects(verifyArchives(dir, version), /清单/)
  unlinkSync(extra)
  const name = 'TVHub-' + version + '-' + editions[0]
  const file = join(dir, name)
  writeFileSync(file, 'different')
  await assert.rejects(verifyArchives(dir, version), /SHA-256/)
  writeFileSync(file, name)
  writeFileSync(file + '.sha256', createHash('sha256').update(name).digest('hex') + '  ../' + name)
  await assert.rejects(verifyArchives(dir, version), /SHA-256/)
  unlinkSync(file + '.sha256')
  await assert.rejects(verifyArchives(dir, version), /清单/)
})

test('同一镜像标签必须同时包含两种 Linux 架构', () => {
  const amd = { platform: { os: 'linux', architecture: 'amd64' } }
  const arm = { platform: { os: 'linux', architecture: 'arm64' } }
  assert.doesNotThrow(() => verifyManifest({ manifests: [arm, amd] }))
  for (const manifests of [
    [amd],
    [arm, arm],
    [amd, arm, amd],
    [amd, { platform: { os: 'darwin', architecture: 'arm64' } }],
  ])
    assert.throws(() => verifyManifest({ manifests }), /平台/)
})
