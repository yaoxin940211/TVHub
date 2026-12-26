import { createZip } from './archive.mjs'
import { createHash } from 'node:crypto'
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { output, tag } from './version.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const name = 'TVHub-Source'
const archive = 'TVHub-' + tag + '-Source.zip'
mkdirSync(output, { recursive: true })
const stage = mkdtempSync(join(output, '.source-'))
try {
  const project = join(stage, name)
  mkdirSync(project)
  const files = [
    '.gitattributes',
    '.gitignore',
    '.dockerignore',
    '.editorconfig',
    '.prettierrc.json',
    '.prettierignore',
    'eslint.config.mjs',
    'playwright.config.ts',
    'Dockerfile',
    'compose.yaml',
    'docs/spec.md',
    'docs/platforms.md',
    '.agents/architecture.md',
    '.agents/database.md',
    '.agents/playback.md',
    '.agents/testing.md',
    'test/fixtures/guide.xml',
    'test/fixtures/live.m3u',
    'test/fixtures/vod.json',
    'test/fixtures/downloads.json',
    'test/fixtures/playback.json',
    'AGENTS.md',
    'README.md',
    'CHANGELOG.md',
    'docs/guide.md',
    'docs/releasing.md',
    'index.html',
    'package.json',
    'package-lock.json',
    'start.cmd',
    'stop.cmd',
    'restart.cmd',
    'tvhub-home.cmd',
    'tsconfig.json',
    'vite.config.ts',
  ]
  for (const file of files) cpSync(join(root, file), join(project, file))
  // Never copy the working directory wholesale. Only include development inputs.
  for (const dir of ['src', 'test', 'public', 'packaging', 'scripts']) {
    cpSync(join(root, dir), join(project, dir), {
      recursive: true,
      filter(path) {
        const stat = lstatSync(path)
        return (
          stat.isDirectory() ||
          (stat.isFile() && /\.(?:ts|vue|css|svg|png|mjs|cjs|cmd|ps1|sh|txt)$/i.test(path))
        )
      },
    })
  }
  createZip(stage, archive, name)
  const hash = createHash('sha256')
    .update(readFileSync(join(stage, archive)))
    .digest('hex')
  renameSync(join(stage, archive), join(output, archive))
  writeFileSync(join(output, archive + '.sha256'), hash + '  ' + archive + '\r\n')
  console.log(join(output, archive))
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 3 })
}
