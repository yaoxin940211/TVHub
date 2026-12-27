import type { PhoneDownload } from './shared/phone'

type Selection = { film: string; path: string }
type Job = { token?: string; pending?: Promise<PhoneDownload> }

export class PhoneDownloadError extends Error {}

export function createPhoneClient(api: string) {
  const jobs = new Map<string, Job>()
  const key = ({ film, path }: Selection) => film + ':' + path

  async function release(token: string) {
    await fetch(api + '/' + token + '/cancel', {
      method: 'POST',
      headers: { 'X-TVHub': '1' },
      keepalive: true,
    }).catch(() => {})
  }

  async function refresh({ film, path }: Selection, job: Job) {
    const signal = AbortSignal.timeout(20000)
    const response = job.token
      ? await fetch(api + '/' + job.token, { signal })
      : await fetch(api, {
          signal,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-TVHub': '1' },
          body: JSON.stringify({ film, path }),
        })
    const data: PhoneDownload = await response.json()
    if (!response.ok || data.state === 'failed') {
      if (response.status === 404 || data.state === 'failed') job.token = undefined
      if (data.token) void release(data.token)
      throw new PhoneDownloadError(data.error || '准备失败，请更换线路')
    }
    job.token = data.token
    return data
  }

  function read(selection: Selection) {
    const id = key(selection)
    const job: Job = jobs.get(id) ?? {}
    // 关闭后立即重开时，首次申请可能还没有返回凭据。
    if (job.pending) return job.pending
    jobs.set(id, job)
    job.pending = refresh(selection, job).finally(() => {
      job.pending = undefined
      if (!job.token && jobs.get(id) === job) jobs.delete(id)
    })
    return job.pending
  }

  async function cancel(selection: Selection) {
    const id = key(selection)
    const job = jobs.get(id)
    if (!job) return
    jobs.delete(id)
    if (!job.token) await job.pending?.catch(() => {})
    if (job.token) await release(job.token)
  }
  return { read, cancel }
}
