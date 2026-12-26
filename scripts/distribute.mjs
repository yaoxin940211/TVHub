import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tag } from '../packaging/version.mjs'
import { architectures, releasePlan, verifyArchives, verifyManifest } from '../packaging/release.mjs'

const { GITHUB_SHA: sha, GITHUB_REPOSITORY: repo } = process.env
const publish = process.argv[2] === '--publish'
if (!repo || !sha || !['--publish', '--rehearse'].includes(process.argv[2]))
  throw Error('仅在 CI 中运行，指定 --rehearse 或 --publish')
if (
  publish &&
  (process.env.GITHUB_EVENT_NAME !== 'push' ||
    process.env.GITHUB_REF !== 'refs/tags/' + tag ||
    !process.env.GH_TOKEN ||
    !process.env.GITHUB_ACTOR)
)
  throw Error('发布需要受信任的版本标签和 GitHub 授权')

const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit' })
const json = (cmd, ...args) => JSON.parse(execFileSync(cmd, args, { encoding: 'utf8' }))
const image = (publish ? 'ghcr.io/' : '127.0.0.1:5000/') + repo.toLowerCase()
const files = await verifyArchives('archives', tag)
const previous = publish
  ? json('gh', 'release', 'list', '--repo', repo, '--limit', '1000', '--json', 'tagName,isDraft,isPrerelease')
  : []
const { prerelease, latest } = releasePlan(tag, previous)
const refs = []
for (const arch of architectures) {
  run('docker', 'load', '--input', join('images', arch + '.tar'))
  const local = 'tvhub:ci-' + arch
  const [meta] = json('docker', 'image', 'inspect', local)
  const labels = meta.Config.Labels
  if (
    meta.Architecture !== arch ||
    meta.Os !== 'linux' ||
    labels['org.opencontainers.image.source'] !== 'https://github.com/' + repo ||
    labels['org.opencontainers.image.revision'] !== sha ||
    labels['org.opencontainers.image.version'] !== tag
  )
    throw Error('镜像来源、版本或架构不匹配 ' + arch)
  const ref = image + ':' + tag + '-' + arch
  run('docker', 'tag', local, ref)
  refs.push(ref)
}

if (publish)
  execFileSync('docker', ['login', 'ghcr.io', '--username', process.env.GITHUB_ACTOR, '--password-stdin'], {
    input: process.env.GH_TOKEN,
    stdio: ['pipe', 'inherit', 'inherit'],
  })
for (const ref of refs) run('docker', 'push', ref)
function createIndex(ref, sources) {
  run('docker', 'buildx', 'imagetools', 'create', '--tag', ref, ...sources)
  verifyManifest(json('docker', 'buildx', 'imagetools', 'inspect', '--raw', ref))
  console.log('已验证', ref, 'linux/amd64 + linux/arm64')
}

const version = image + ':' + tag
createIndex(version, refs)
if (publish) {
  run(
    'gh',
    'release',
    'create',
    tag,
    '--repo',
    repo,
    '--verify-tag',
    '--title',
    'TVHub ' + tag,
    '--generate-notes',
    '--notes',
    'Docker (linux/amd64, linux/arm64)\n\n    docker pull ' + version + '\n',
    '--latest=' + latest,
    ...(prerelease ? ['--prerelease'] : []),
    ...files,
  )
}
if (latest) createIndex(image + ':latest', [version])
