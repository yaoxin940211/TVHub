import type { UpdateStatus } from './shared/admin.ts'
import pkg from '../package.json' with { type: 'json' }
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Express } from 'express'
import { fixedDispatcher } from './outbound-ports.ts'

const releases = 'https://github.com/yaoxin940211/TVHub/releases'

// Match the portable updater: only a stable tag at the project's latest release URL.
async function latestTag(request: typeof fetch) {
  const response = await request(releases + '/latest', {
    ...(fixedDispatcher && { dispatcher: fixedDispatcher }),
    method: 'HEAD',
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  })
  const location = response.headers.get('location')
  const prefix = releases + '/tag/'
  if (response.status < 300 || response.status >= 400 || !location?.startsWith(prefix)) throw Error()
  const tag = location.slice(prefix.length)
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw Error()
  return tag
}

export function newerStable(current: string, latest: string) {
  const local = current.slice(1).split('-')[0].split('.').map(Number)
  const remote = latest.slice(1).split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (remote[i] !== local[i]) return remote[i] > local[i]
  }
  return current.includes('-')
}

export function createUpdateChecker(request = fetch) {
  const current = 'v' + pkg.version
  const status: UpdateStatus = {
    current,
    automatic: process.env.TVHUB_AUTO_UPDATE !== '0' && process.env.TVHUB_OFFLINE !== '1',
    portable:
      process.platform === 'win32' &&
      typeof __filename === 'string' &&
      process.env.TVHUB_BUNDLE === 'portable',
    latest: '',
    available: false,
    checkedAt: 0,
    failed: false,
  }
  let pending: Promise<typeof status> | undefined
  async function refresh() {
    try {
      if (process.env.TVHUB_OFFLINE === '1') throw Error('离线模式')
      const latest = await latestTag(request)
      status.latest = latest
      status.available = newerStable(current, latest)
      status.checkedAt = Date.now()
      status.failed = false
    } catch {
      // A temporary network failure must not erase a known update.
      status.failed = true
    }
    return status
  }
  function check() {
    return (pending ??= refresh().finally(() => (pending = undefined)))
  }
  return { status, check }
}

export type { UpdateStatus } from './shared/admin.ts'

// A detached cmd launcher keeps PowerShell alive after the server exits.
// Only pass server-generated arguments to the shell.
function prepareUpgrade(tag: string, ready: () => void, failed: () => void) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw Error('版本号无效')
  const shell = join(process.env.SystemRoot!, 'System32/cmd.exe')
  const id = randomUUID()
  const signal = join('data', '.upgrade-' + id)
  const child = spawn(shell, ['/d', '/c', '.\\update.cmd', '/web', String(process.pid), tag, id], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  })
  // A detached Windows console cannot reliably share the old server's stdout.
  const timer = setInterval(() => {
    if (!existsSync(signal)) return
    clearInterval(timer)
    ready()
  }, 500)
  function finish() {
    clearInterval(timer)
    child.off('close', finish)
    failed()
  }
  child.once('close', finish)
  child.once('error', finish)
}

export function installUpgrade(
  app: Express,
  status: UpdateStatus,
  shutdown: () => void,
  prepare = prepareUpgrade,
) {
  let preparing = false
  app.post('/api/admin/upgrade', (req, res) => {
    if (!res.locals.local || !status.portable) {
      return res.status(403).json({ error: '请在运行 Windows 便携版的服务电脑上升级' })
    }
    if (preparing) return res.status(409).json({ error: '正在升级，请勿重复操作' })
    if (!status.available || status.failed || req.body?.version !== status.latest) {
      return res.status(409).json({ error: '请重新检查更新后再升级' })
    }
    preparing = true
    try {
      prepare(status.latest, shutdown, () => {
        preparing = false
      })
      res.status(202).json({ ok: true })
    } catch {
      preparing = false
      res.status(500).json({ error: '无法启动升级工具，请检查便携版文件' })
    }
  })
  return () => preparing
}
