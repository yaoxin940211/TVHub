import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { create } from 'tar'

// Windows Server 2025 can crash in tar.exe with exit code 0xc0000005.
// Use the same PAX writer on all platforms, including for non-ASCII station logos.
export async function createTar(cwd, file, ...entries) {
  await create({ cwd, file, gzip: true, portable: true, strict: true }, entries)
}

export function createZip(cwd, archive, ...entries) {
  // Windows Server 2025 的 tar.exe 在 CI 压缩便携包时崩溃，优先使用预装的 7-Zip。
  const sevenZip = process.env.ProgramFiles && join(process.env.ProgramFiles, '7-Zip', '7z.exe')
  const options = { cwd, stdio: 'inherit' }
  if (process.platform !== 'win32') {
    // Python explicitly flags UTF-8 filenames, including the Chinese channel logos.
    try {
      execFileSync('python3', ['-m', 'zipfile', '-c', archive, ...entries], options)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      execFileSync('zip', ['-qr', archive, ...entries], options)
    }
  } else if (sevenZip && existsSync(sevenZip)) {
    execFileSync(sevenZip, ['a', '-tzip', '-mcu=on', archive, ...entries], options)
  } else {
    execFileSync('tar.exe', ['-a', '-cf', archive, '--options', 'zip:hdrcharset=UTF-8', ...entries], options)
  }
}

// Exercise the same ZIP reader as packaging/update.ps1. Windows tar.exe
// can silently skip UTF-8 filenames on machines with a different locale.
export function extractWindowsZip(archive, destination) {
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  execFileSync(
    shell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
        '[IO.Compression.ZipFile]::ExtractToDirectory($env:TVHUB_ZIP,$env:TVHUB_UNPACK)',
    ],
    {
      env: { ...process.env, TVHUB_ZIP: resolve(archive), TVHUB_UNPACK: resolve(destination) },
      stdio: 'inherit',
      windowsHide: true,
    },
  )
}
