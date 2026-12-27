import type { CatalogRule } from './shared/vod-rules.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { SyncProgress } from './vod.ts'
import { Worker } from 'node:worker_threads'
import { dirname, join } from 'node:path'
import { reader, type CatalogRequests, type CatalogResults } from './catalog-query.ts'
import { initSearch } from './search-index.ts'
import { isPlaybackWrite } from './maintenance.ts'

export type Maintenance =
  | { action: 'deleteProgress'; id: 0; viewer: string; film: string }
  | {
      action: 'progress'
      id: 0
      values: [string, string, string, string, string, number, number, number, number]
    }
  | {
      action: 'checked'
      id: number
      url: string
      values: [
        number,
        number | null,
        number | null,
        string | null,
        number | null,
        string,
        number,
        number,
        number,
      ]
    }
  | { action: 'sync'; id: number; address: string; keyword: string }
  | { action: 'rule'; id: 0; rule: CatalogRule }
  | { action: 'adult'; id: 0; show: boolean }
  | { action: 'toggle' | 'remove'; id: number }
  | { action: 'live'; id: number; data: Uint8Array; base?: string; group: string; guide: boolean }
type Rpc = { id: number; type: keyof CatalogRequests | 'maintain'; data: unknown }
type Result = { id: number; result?: unknown; error?: string; progress?: SyncProgress }

function thread(
  file: string,
  writer: boolean,
  indexed: boolean,
  pressure: SharedArrayBuffer,
  interactive = false,
) {
  let worker: Worker | undefined,
    seq = 0
  const jobs = new Map<
    number,
    { resolve: (arg: unknown) => void; reject: (e: Error) => void; onPage?: (v: SyncProgress) => void }
  >()
  function reset(error: Error) {
    worker = undefined
    for (const job of jobs.values()) job.reject(error)
    jobs.clear()
  }
  function launch() {
    const path =
      typeof __filename === 'string'
        ? join(dirname(__filename), 'catalog-worker.cjs')
        : new URL('./catalog-worker.cjs', import.meta.url)
    const next = new Worker(path, {
      workerData: { file, writer, indexed, pressure, interactive },
      execArgv: [],
    })
    worker = next
    next.on('message', ({ id, result, error, progress }: Result) => {
      if (next !== worker) return
      const task = jobs.get(id)
      if (progress) {
        task?.onPage?.(progress)
        return
      }
      jobs.delete(id)
      if (!jobs.size) next.unref()
      if (error) task?.reject(Error(error))
      else task?.resolve(result)
    })
    next.on('error', (e) => {
      if (next === worker) {
        console.error('片库线程异常', e.message)
        reset(e)
      }
    })
    next.on('exit', () => {
      if (next === worker) reset(Error('片库线程已退出'))
    })
    next.unref()
  }
  launch()
  return {
    run(type: Rpc['type'], data: unknown, onPage?: (v: SyncProgress) => void) {
      if (jobs.size >= 96) return Promise.reject(Error('片库繁忙，请稍后重试'))
      if (!worker) launch()
      const id = ++seq
      return new Promise<unknown>((resolve, reject) => {
        jobs.set(id, { resolve, reject, onPage })
        try {
          worker!.ref()
          worker!.postMessage({ id, type, data } satisfies Rpc)
        } catch (e) {
          jobs.delete(id)
          if (!jobs.size) worker!.unref()
          reject(e)
        }
      })
    },
    async close() {
      const closing = worker
      reset(Error('片库服务已关闭'))
      await closing?.terminate()
    },
  }
}

let pool: ReturnType<typeof create> | undefined
function create(file: string, indexed: boolean) {
  const pressure = new SharedArrayBuffer(4)
  const query = thread(file, false, indexed, pressure),
    maintain = thread(file, true, indexed, pressure)
  // Small playback writes must not queue behind a large WAL checkpoint
  // or wait for a source index to be built on the maintenance worker.
  const playback = thread(file, true, false, pressure, true)
  return { query, maintain, playback, pressure: new Int32Array(pressure) }
}
export function startCatalog(db: DatabaseSync, file: string) {
  if (pool) throw Error('片库已启动')
  pool = create(file, initSearch(db))
}
export function setCatalogPressure(level: number) {
  if (pool) Atomics.store(pool.pressure, 0, level)
}
export async function closeCatalog() {
  const current = pool
  pool = undefined
  pending.clear()
  await Promise.all([current?.query.close(), current?.maintain.close(), current?.playback.close()])
}
export function maintenance(task: Maintenance, onPage?: (v: SyncProgress) => void) {
  const writer = isPlaybackWrite(task) ? pool?.playback : pool?.maintain
  return writer?.run('maintain', task, onPage) as Promise<number> | undefined
}
const pending = new Map<string, Promise<unknown>>()
export async function readCatalog<T extends keyof CatalogRequests>(
  db: DatabaseSync,
  type: T,
  data: CatalogRequests[T],
): Promise<CatalogResults[T]> {
  if (!pool) {
    const run = reader(db)[type] as unknown as (data: CatalogRequests[T]) => CatalogResults[T]
    return run(data)
  }
  const key = JSON.stringify([type, data])
  let result = pending.get(key)
  if (!result) {
    result = pool.query.run(type, data).finally(() => pending.delete(key))
    pending.set(key, result)
  }
  return result as Promise<CatalogResults[T]>
}
