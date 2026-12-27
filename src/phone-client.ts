import type { PhoneEntry } from './shared/phone'
import type { Detail, Part, Source } from './shared/vod'
import type { InjectionKey } from 'vue'

export type PhoneSelection = { film: Detail; line: Source; part: Part }
export const openPhone: InjectionKey<(item: PhoneSelection) => void> = Symbol('手机下载中心')

export class PhoneDownloadError extends Error {}

export function browserKey(create = true) {
  const name = 'tvhub.phone.browser'
  const stored = localStorage.getItem(name)
  if (stored && /^[a-f0-9]{32}$/.test(stored)) return stored
  if (!create) return
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('')
  localStorage.setItem(name, id)
  return id
}

export function createPhoneClient(api: string, device: string) {
  async function request(path: string, body?: object) {
    const response = await fetch(api + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-TVHub': '1', 'X-TVHub-Phone': device, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      keepalive: !!body,
      cache: 'no-store',
      signal: AbortSignal.timeout(20000),
    })
    if (response.status === 204) return
    const data = await response.json().catch(() => null)
    if (!response.ok || !data) throw new PhoneDownloadError(data?.error || '请求失败，请稍后重试')
    return data
  }
  return {
    list: (): Promise<PhoneEntry[]> => request('/center'),
    async add(film: string, paths: string[]): Promise<PhoneEntry[]> {
      if (paths.length === 1) return [await request('', { film, path: paths[0] })]
      return request('/batch', { film, paths })
    },
    cancel: async (token: string): Promise<void> => {
      await request('/' + token + '/cancel', {})
    },
  }
}
