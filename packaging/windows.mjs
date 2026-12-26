import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { backup, DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  existsSync,
  readdirSync,
  copyFileSync,
  cpSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { output, tag } from './version.mjs'
import { createZip } from './zip.mjs'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))
if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('打包需要 Windows x64 版 Node.js')
const probe = execFileSync('where.exe', ['ffprobe.exe'], { encoding: 'utf8' }).split(/\r?\n/)[0]
const ffmpeg = execFileSync('where.exe', ['ffmpeg.exe'], { encoding: 'utf8' }).split(/\r?\n/)[0]
mkdirSync(output, { recursive: true })
const temp = mkdtempSync(join(output, '.build-'))
const app = join(temp, 'TVHub')
const runtime = join(app, 'runtime')
const licenses = join(app, 'licenses')
const read = (path) => readFileSync(path, 'utf8')
const windowsText = (name, text) => writeFileSync(join(app, name), text.replace(/\r?\n/g, '\r\n'))

function notices() {
  cpSync('packaging/licenses', licenses, { recursive: true })
  copyFileSync(join(dirname(process.execPath), 'LICENSE'), join(licenses, 'Node.txt'))
  const version = execFileSync(probe, ['-version'], { encoding: 'utf8' }).split(/\r?\n/)[0]
  const packages = JSON.parse(read('package-lock.json')).packages
  const texts = [
    'Node.js ' + process.version + '   https://nodejs.org/',
    execFileSync(ffmpeg, ['-version'], { encoding: 'utf8' }).split(/\r?\n/)[0],
    version +
      '\nhttps://www.gyan.dev/ffmpeg/builds/\nhttps://ffmpeg.org/download.html\n' +
      execFileSync(probe, ['-hide_banner', '-L'], { encoding: 'utf8' }),
  ]
  for (const [path, info] of Object.entries(packages)) {
    if (!path || info.dev || !existsSync(path)) continue
    const name = JSON.parse(read(join(path, 'package.json'))).name
    const file = readdirSync(path).find((f) => /^(license|licence|copying)(\..*)?$/i.test(f))
    texts.push(
      name +
        ' ' +
        info.version +
        '\n' +
        (file ? read(join(path, file)) : read(join(licenses, name + '.txt'))),
    )
  }
  windowsText('licenses/NOTICE.txt', texts.join('\n\n----------------------------\n\n'))
}

async function snapshot() {
  const file = join(temp, 'snapshot.db')
  const source = new DatabaseSync('data/tvhub.db', { readOnly: true })
  try {
    await backup(source, file, { rate: 1024 })
  } finally {
    source.close()
  }
  const db = new DatabaseSync(file)
  try {
    // Only the compacted, credential-free copy enters the archive.
    db.exec(`PRAGMA secure_delete=ON; DELETE FROM admin;
      DROP TABLE IF EXISTS viewer_tokens;
      DROP TABLE IF EXISTS viewer_progress;
      DROP TABLE IF EXISTS viewers;
      DROP TABLE IF EXISTS hub_identity;`)
    db.prepare('VACUUM INTO ?').run(join(app, 'seed.db'))
  } finally {
    db.close()
  }
  const check = new DatabaseSync(join(app, 'seed.db'), { readOnly: true })
  try {
    if (
      check.prepare('select 1 from admin').get() ||
      check
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE name IN ('viewer_tokens','viewer_progress','viewers','hub_identity')",
        )
        .get() ||
      check.prepare('pragma quick_check').get().quick_check !== 'ok'
    )
      throw Error('片库副本校验失败')
    console.log('片库快照', check.prepare('select count(*) as titles from vod_titles').get())
  } finally {
    check.close()
  }
}

async function archive(edition) {
  const name = 'TVHub-' + tag + '-Windows-x64-' + edition + '.zip'
  const file = join(temp, name)
  console.log('正在压缩', name)
  if (edition === 'Updater') createZip(app, file, 'update.cmd', 'update.ps1')
  else createZip(temp, name, 'TVHub')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  renameSync(file, join(output, name))
  writeFileSync(join(output, name + '.sha256'), hash.digest('hex') + '  ' + name + '\r\n')
}
try {
  mkdirSync(runtime, { recursive: true })
  copyFileSync(process.execPath, join(runtime, 'node.exe'))
  copyFileSync(probe, join(runtime, 'ffprobe.exe'))
  copyFileSync(ffmpeg, join(runtime, 'ffmpeg.exe'))
  cpSync('dist', join(app, 'dist'), { recursive: true })
  windowsText('start.cmd', read('packaging/start.cmd'))
  windowsText('update.cmd', read('packaging/update.cmd'))
  windowsText('update.ps1', '\ufeff' + read('packaging/update.ps1'))
  windowsText('stop.cmd', read('stop.cmd'))
  windowsText('README.txt', '\ufeff' + read('packaging/README.txt').replace('TVHub ', 'TVHub ' + tag + ' '))
  notices()
  await build({
    entryPoints: ['packaging/portable.cjs'],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    // catalog.ts resolves the bundled worker beside __filename in CommonJS.
    define: { 'import.meta.url': 'undefined' },
    // node-cron's ESM build reads import.meta.url, unavailable in a CJS bundle.
    alias: { 'node-cron': createRequire(import.meta.url).resolve('node-cron') },
    outfile: join(runtime, 'server.cjs'),
  })
  await build({
    entryPoints: ['src/catalog-worker.ts'],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile: join(runtime, 'catalog-worker.cjs'),
  })
  await archive('Updater')
  await archive('Lite')
  if (process.argv.includes('--with-data')) {
    console.log('生成脱敏片库快照，包含本机所有订阅来源，请勿公开。')
    await snapshot()
    await archive('Full')
  }
  console.log('输出目录', output)
} finally {
  // This unique staging directory is created by mkdtempSync under release.
  if (dirname(temp) === output) rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}
