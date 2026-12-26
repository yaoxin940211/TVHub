import pkg from '../package.json' with { type: 'json' }

const releases = 'https://github.com/yaoxin940211/TVHub/releases'

// Match the portable updater: only a stable tag at the project's latest release URL.
async function latestTag(request: typeof fetch) {
  const response = await request(releases + '/latest', {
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
  const status = {
    current,
    automatic: process.env.TVHUB_AUTO_UPDATE !== '0',
    portable: typeof __filename === 'string',
    latest: '',
    available: false,
    checkedAt: 0,
    failed: false,
  }
  let pending: Promise<typeof status> | undefined
  async function refresh() {
    try {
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

export type UpdateStatus = ReturnType<typeof createUpdateChecker>['status']
