import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function createZip(cwd, archive, ...entries) {
  // Windows Server 2025 的 tar.exe 在 CI 压缩便携包时崩溃，优先使用预装的 7-Zip。
  const sevenZip = process.env.ProgramFiles && join(process.env.ProgramFiles, '7-Zip', '7z.exe')
  const options = { cwd, stdio: 'inherit' }
  if (sevenZip && existsSync(sevenZip)) {
    execFileSync(sevenZip, ['a', '-tzip', archive, ...entries], options)
  } else {
    execFileSync('tar.exe', ['-a', '-cf', archive, ...entries], options)
  }
}
