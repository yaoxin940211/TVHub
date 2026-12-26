import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scripts = fileURLToPath(new URL('.', import.meta.url))
const ffmpeg = 'ffmpeg-8.1.4'
const sourceHash = '8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac'

export function unixTarget(platform = process.platform, arch = process.arch) {
  if (!['linux', 'darwin'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
    throw Error('请在 Linux 或 macOS 的 x64 / arm64 主机上构建，Windows x64 请用 npm run pack:win')
  }
  const mac = platform === 'darwin'
  return {
    edition: (mac ? 'macOS' : 'Linux') + '-' + arch + '-Lite',
    launcher: mac ? 'start.command' : 'start.sh',
  }
}

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit' })
}

function installBinary(file, destination) {
  copyFileSync(file, destination)
  chmodSync(destination, 0o755)
  if (process.platform === 'darwin') {
    if (file !== process.execPath) run('codesign', ['--force', '--sign', '-', destination])
    const deps = execFileSync('otool', ['-L', destination], { encoding: 'utf8' })
    if (/^\s+(?!\/(?:usr\/lib|System\/Library)\/)\S/m.test(deps))
      throw Error('运行时依赖了系统外的动态库\n' + deps)
  } else {
    const deps = execFileSync('readelf', ['-d', destination], { encoding: 'utf8' })
    if (
      deps
        .split('\n')
        .some(
          (line) =>
            line.includes('(NEEDED)') &&
            (file !== process.execPath ||
              !/\[(?:lib(?:dl|stdc\+\+|gcc_s|pthread|c|m|rt)|ld-linux-[\w-]+)\.so[.\d]*\]/.test(line)),
        )
    ) {
      throw Error('请使用 Node.js 官方二进制和静态 FFmpeg\n' + deps)
    }
  }
}

// Build the media tools for the same CPU as Node. Nothing is installed on the host.
export function installUnixRuntime(root) {
  const { edition, launcher } = unixTarget()
  const licenses = join(root, 'licenses')
  mkdirSync(licenses)
  copyFileSync(join(scripts, 'start.sh'), join(root, launcher))
  chmodSync(join(root, launcher), 0o755)
  installBinary(process.execPath, join(root, 'runtime/node'))
  copyFileSync(resolve(dirname(process.execPath), '../LICENSE'), join(licenses, 'Node-LICENSE.txt'))
  if (process.platform === 'linux')
    copyFileSync(
      process.env.TVHUB_MUSL_LICENSE || '/usr/share/doc/musl/copyright',
      join(licenses, 'musl.txt'),
    )

  const archive = ffmpeg + '.tar.xz'
  const tarball = join(licenses, archive)
  if (process.env.TVHUB_FFMPEG_SOURCE) copyFileSync(process.env.TVHUB_FFMPEG_SOURCE, tarball)
  else
    run('curl', [
      '-fsSL',
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '--retry',
      '3',
      '--max-time',
      '180',
      '-o',
      tarball,
      'https://ffmpeg.org/releases/' + archive,
    ])
  if (createHash('sha256').update(readFileSync(tarball)).digest('hex') !== sourceHash)
    throw Error(archive + ' SHA-256 校验失败，未解压')

  const work = mkdtempSync(join(tmpdir(), 'tvhub-media-'))
  try {
    run('tar', ['-xf', tarball, '-C', work])
    const src = join(work, ffmpeg)
    const script = join(scripts, 'build-ffmpeg.sh')
    run('sh', [script], src)
    for (const name of ['ffmpeg', 'ffprobe']) installBinary(join(src, name), join(root, 'runtime', name))
    copyFileSync(join(src, 'COPYING.LGPLv2.1'), join(licenses, 'FFmpeg-LGPLv2.1.txt'))
    copyFileSync(script, join(licenses, 'build-ffmpeg.sh'))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  return {
    edition,
    instructions:
      '已内置 Node.js、FFmpeg 和 FFprobe。在终端运行 ./' +
      launcher +
      '。\n' +
      'licenses 包含运行时许可、FFmpeg 完整源码和构建脚本。可在解压后的 FFmpeg 源码目录执行 sh ../build-ffmpeg.sh 重新构建并替换 runtime 中的工具。',
  }
}
