import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The portable CommonJS bundle has no import.meta.url.
const here = typeof __dirname === 'string' ? __dirname : dirname(fileURLToPath(import.meta.url))
function executable(name: string) {
  return process.platform === 'win32' && process.arch === 'x64' && process.env.TVHUB_BUNDLE !== 'server'
    ? join(here, '..', 'runtime', name + '.exe')
    : name
}

export const ffmpeg = executable('ffmpeg')
export const ffprobe = executable('ffprobe')
