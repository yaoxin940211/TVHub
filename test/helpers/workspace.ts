import type { TestContext } from 'node:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

export function temporaryDirectory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tvhub-test-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }))
  return dir
}
