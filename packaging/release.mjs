import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { unixTarget } from './unix.mjs'

export const architectures = ['amd64', 'arm64']
export const editions = [
  'Windows-x64-Lite.zip',
  'Windows-x64-Updater.zip',
  'Server.tar.gz',
  'Source.zip',
  ...['linux', 'darwin'].flatMap((os) =>
    ['x64', 'arm64'].map((arch) => unixTarget(os, arch).edition + '.tar.gz'),
  ),
]

// Every public file must have an exact expected name. Never trust a path from a checksum file.
export async function verifyArchives(dir, tag) {
  const files = editions.flatMap((edition) => {
    const file = 'TVHub-' + tag + '-' + edition
    return [file, file + '.sha256']
  })
  const names = readdirSync(dir)
  if (names.length !== files.length || names.some((f) => !files.includes(f)))
    throw Error('发布附件清单不匹配')
  const paths = files.map((name) => join(dir, name))
  for (const file of paths) {
    const stat = lstatSync(file)
    if (!stat.isFile() || !stat.size) throw Error('附件为空或不是普通文件 ' + file)
  }
  for (let i = 0; i < files.length; i += 2) {
    const hash = createHash('sha256')
    for await (const data of createReadStream(paths[i])) hash.update(data)
    const digest = hash.digest('hex') + '  ' + files[i]
    if (readFileSync(paths[i + 1], 'utf8').trimEnd() !== digest) throw Error('SHA-256 校验失败 ' + files[i])
    console.log('SHA-256 OK', files[i])
  }
  return paths
}

export function releasePlan(tag, releases) {
  if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag) || tag.length > 120) throw Error('无效的版本标签')
  if (releases.some((r) => r.tagName === tag)) throw Error('该版本已存在，请先核对已发布版本和草稿')
  const prerelease = tag.includes('-')
  const stable = releases.filter((r) => !r.isDraft && !r.isPrerelease && /^v\d+\.\d+\.\d+$/.test(r.tagName))
  const latest =
    !prerelease &&
    stable.every(({ tagName }) => {
      const next = tag.slice(1).split('.').map(Number)
      const current = tagName.slice(1).split('.').map(Number)
      const i = next.findIndex((n, i) => n !== current[i])
      return i >= 0 && next[i] > current[i]
    })
  return { prerelease, latest }
}

export function verifyManifest(index) {
  const platforms = index.manifests.map(({ platform }) => platform.os + '/' + platform.architecture).sort()
  if (platforms.join(',') !== architectures.map((arch) => 'linux/' + arch).join(',')) {
    throw Error('镜像平台不匹配 ' + platforms.join(','))
  }
}
