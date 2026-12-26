import { fork } from 'node:child_process'
import { once } from 'node:events'
import { rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// A fresh child owns its own SQLite files, queue and HTTP listener. Never reuse a running server.
export async function startPreview() {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const child = fork(resolve(root, 'scripts/dev.ts'), ['--ui'], {
    cwd: root,
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  try {
    const ready = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(60000) }).then(
        ([m]) => m as { url: string; work: string },
      ),
      exited.then(([code]) => {
        throw Error('开发服务提前退出 ' + code)
      }),
    ])
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(ready.url) || dirname(ready.work) !== resolve(root, '.dev'))
      throw Error('开发服务未隔离')
    return {
      ...ready,
      async close() {
        if (child.connected) child.send('stop')
        const force = setTimeout(() => child.kill(), 8000).unref()
        await exited
        clearTimeout(force)
        await rm(ready.work, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 })
      },
    }
  } catch (error) {
    child.kill()
    throw error
  }
}
