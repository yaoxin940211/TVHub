import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const version = '8.0.1'
const build = `ffmpeg-${version}-essentials_build`
const url = `https://github.com/GyanD/codexffmpeg/releases/download/${version}/${build}.zip`
const archiveHash = 'e2aaeaa0fdbc397d4794828086424d4aaa2102cef1fb6874f6ffd29c0b88b673'
const hashes = {
  'ffmpeg.exe': '5af82a0d4fe2b9eae211b967332ea97edfc51c6b328ca35b827e73eac560dc0d',
  'ffprobe.exe': '192a1d6899059765ac8c39764fc3148d4e6049955956dc2029f81f4bd6a8972d',
}
export const runtime = fileURLToPath(new URL('../runtime/', import.meta.url))

async function matches(file, expected) {
  const hash = createHash('sha256')
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    return hash.digest('hex') === expected
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

function systemTool(name, args) {
  execFileSync(join(process.env.SystemRoot, 'System32', name), args, { stdio: 'inherit', windowsHide: true })
}

function download(file) {
  console.log(`正在下载 FFmpeg 和 FFprobe ${version}（约 101 MiB）…`)
  systemTool('curl.exe', [
    '-q',
    '-fL',
    '--proto',
    '=https',
    '--connect-timeout',
    '20',
    '--max-time',
    '600',
    '--retry',
    '3',
    '--output',
    file,
    url,
  ])
}

export async function ensureFFmpeg(dir = runtime, fetchArchive = download) {
  const needed = []
  for (const [name, hash] of Object.entries(hashes)) {
    if (!(await matches(join(dir, name), hash))) needed.push(name)
  }
  if (!needed.length) return

  mkdirSync(dir, { recursive: true })
  const temp = mkdtempSync(join(dir, '.install-'))
  try {
    const zip = join(temp, build + '.zip')
    await fetchArchive(zip)
    if (!(await matches(zip, archiveHash))) throw Error('FFmpeg 压缩包 SHA-256 校验失败')
    systemTool('tar.exe', [
      '-xf',
      zip,
      '-C',
      temp,
      '--strip-components',
      '2',
      ...needed.map((name) => build + '/bin/' + name),
    ])
    // Verify all replacements before touching any installed executable.
    for (const name of needed) {
      if (!(await matches(join(temp, name), hashes[name]))) throw Error(name + ' SHA-256 校验失败')
    }
    for (const name of needed) renameSync(join(temp, name), join(dir, name))
    console.log(`FFmpeg 和 FFprobe ${version} 已就绪。`)
  } catch (error) {
    throw Error(`${error.message}\n请重试，或从 ${url} 解压 bin 中的 ffmpeg.exe 和 ffprobe.exe 到 ${dir}`, {
      cause: error,
    })
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (
  process.platform === 'win32' &&
  process.arch === 'x64' &&
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await ensureFFmpeg().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
