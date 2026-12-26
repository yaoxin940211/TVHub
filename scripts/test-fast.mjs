import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

// Keep new unit tests in the default loop. Only npm test runs real media and OS integration.
const integration = new Set([
  'archive.test.mjs',
  'download.test.ts',
  'portable-update.test.ts',
  'restart.test.mjs',
  'ffmpeg.test.mjs',
  'tvhub-home.test.mjs',
])
const files = readdirSync('test')
  .filter((file) => /\.test\.(ts|mjs)$/.test(file) && !integration.has(file))
  .sort()
  .map((file) => 'test/' + file)
if (!files.length) throw Error('未发现快速测试')
const result = spawnSync(
  process.execPath,
  ['--import', 'tsx', '--test', '--test-concurrency=4', ...process.argv.slice(2), ...files],
  { stdio: 'inherit' },
)
if (result.error) throw result.error
process.exitCode = result.status ?? 1
