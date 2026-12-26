import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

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
