import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
function report(ok, title, advice, optional = false) {
  console.log(ok ? '✓' : optional ? '!' : '✗', title, ok ? '' : advice)
  if (!ok && !optional) process.exitCode = 1
}
const [major, minor] = process.versions.node.split('.').map(Number)
report(
  major > 22 || (major === 22 && minor >= 16),
  'Node ' + process.version + ' ' + process.platform + '/' + process.arch,
  '需要 Node.js 22.16+',
)
const missing = [...Object.keys(pkg.dependencies), ...Object.keys(pkg.devDependencies)].filter(
  (name) => !existsSync(join('node_modules', name, 'package.json')),
)
report(!missing.length, 'npm 依赖', missing.join(', ') + ' 缺失，请在独立开发副本运行 npm ci')
try {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(':memory:')
  db.exec("CREATE VIRTUAL TABLE probe USING fts5(title,tokenize='trigram')")
  db.close()
  report(true, 'SQLite / FTS5')
} catch {
  report(false, 'SQLite / FTS5', '请使用带 SQLite 和 FTS5 的 Node.js')
}
const windows = process.platform === 'win32' && process.arch === 'x64'
for (const name of ['ffmpeg', 'ffprobe']) {
  const path = windows ? join('runtime', name + '.exe') : name
  const result = spawnSync(path, ['-version'], { windowsHide: true, encoding: 'utf8', timeout: 5000 })
  report(
    result.status === 0,
    result.stdout?.split(/\r?\n/)[0] || path,
    windows ? '运行 npm run setup:ffmpeg' : '请安装 FFmpeg 并检查 PATH',
  )
}
for (const [title, raw] of [
  ['开发端口', process.env.TVHUB_DEV_PORT || '3100'],
  ['正式端口', process.env.PORT || '3000'],
]) {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    report(false, title, '端口无效')
    continue
  }
  const probe = createServer()
  await new Promise((resolve) => {
    probe.once('error', (e) => {
      report(false, title + ' ' + port, e.code + '，请保留已有服务并换端口', true)
      resolve()
    })
    probe.listen(port, '127.0.0.1', () =>
      probe.close(() => {
        report(true, title + ' ' + port)
        resolve()
      }),
    )
  })
}
