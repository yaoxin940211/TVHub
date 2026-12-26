import {
  cpSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readdirSync,
  readFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { output, tag } from './version.mjs'
import { bundleServer } from './bundle.mjs'
import { installUnixRuntime } from './unix.mjs'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const directoryOnly = process.argv.includes('--directory')
const portable = process.argv.includes('--portable')
if (portable && directoryOnly) throw Error('--portable 和 --directory 不能同时使用')
mkdirSync(output, { recursive: true })
const stage = mkdtempSync(join(output, '.server-'))
try {
  const root = directoryOnly ? 'release/server' : join(stage, 'TVHub')
  const runtime = join(root, 'runtime')
  mkdirSync(runtime, { recursive: true })
  await bundleServer(runtime, false)
  cpSync('dist', join(root, 'dist'), { recursive: true })
  const read = (file) => readFileSync(file, 'utf8')
  const notices = []
  for (const [path, info] of Object.entries(JSON.parse(read('package-lock.json')).packages)) {
    if (!path || info.dev || !existsSync(path)) continue
    const name = JSON.parse(read(join(path, 'package.json'))).name
    const file = readdirSync(path).find((f) => /^(license|licence|copying)(\..*)?$/i.test(f))
    notices.push(
      name +
        ' ' +
        info.version +
        '\n' +
        read(file ? join(path, file) : join('packaging/licenses', name + '.txt')),
    )
  }
  writeFileSync(join(root, 'NOTICE.txt'), notices.join('\n\n'))
  const { edition, instructions } = portable
    ? installUnixRuntime(root)
    : {
        edition: 'Server',
        instructions: '需要 Node.js 22.16+、FFmpeg 和 FFprobe。请在解压目录运行 node runtime/server.cjs。',
      }
  writeFileSync(
    join(root, 'README.txt'),
    'TVHub ' +
      tag +
      '\n' +
      instructions +
      '\n默认监听 3000 端口，仅在可信局域网使用。设置 TVHUB_LOCAL_ONLY=1 可限制为本机。\n手机可在点播页选择“下载到手机”并保存 MP4，电脑下载管理仅限本机。\n首次密码见 data/initial-admin.txt。保留 data 和 downloads。按 Ctrl+C 停止。\n',
  )
  if (!directoryOnly) {
    const archive = 'TVHub-' + tag + '-' + edition + '.tar.gz'
    const file = join(output, archive)
    execFileSync(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-czf', file, '-C', stage, 'TVHub'], {
      stdio: 'inherit',
    })
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    writeFileSync(file + '.sha256', hash.digest('hex') + '  ' + archive + '\n')
    console.log(file)
  }
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 3 })
}
