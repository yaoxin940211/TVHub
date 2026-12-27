import type { Response } from 'undici'

// 只识别明确的地区提示，不能凭 404、国家名、IP 回显或网页类型推断。
export function regionNotice(body: string) {
  const text = body
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|\s+/gi, ' ')
  const compact = text.replace(/\s/g, '')
  return (
    /请使用(?:中国大陆|国内|大陆)(?:的)?(?:网络|IP)访问|(?:海外|境外)(?:用户|地区|IP|网络)?(?:无法|禁止|不支持|不能)访问|仅(?:限|允许)(?:中国大陆|国内|大陆)(?:地区|用户|网络|IP)*(?:观看|访问|播放)/i.test(
      compact,
    ) ||
    /(?:您所在的?|当前|该|此)(?:地区|区域|国家(?:或地区)?)(?:暂时|暂)?(?:(?:不支持|无法|禁止|不能)(?:播放|观看|访问)|不可用)|(?:地区|区域)限制[，,。:：]?(?:无法|禁止)(?:播放|访问)/.test(
      compact,
    ) ||
    /\b(?:not available|unavailable|not permitted|blocked|restricted|not accessible) (?:for|in|from) (?:your|this) (?:country|region|location|area)\b|^\s*geo[-_ ]?blocked\s*$|"geo[-_ ]?blocked"\s*:\s*true\b|"(?:error|code)"\s*:\s*"geo[-_ ]?blocked"/i.test(
      text,
    )
  )
}

// 仅消费已判为异常的响应。正常视频和订阅不进入这里，不保存正文。
export async function regionPage(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return false
  const limit = 16 * 1024
  const bytes = Buffer.alloc(limit)
  let size = 0
  const timer = setTimeout(() => void reader.cancel().catch(() => {}), 600)
  try {
    while (size < limit) {
      const { done, value } = await reader.read()
      if (done) break
      const n = Math.min(value.byteLength, limit - size)
      bytes.set(value.subarray(0, n), size)
      size += n
    }
    return regionNotice(bytes.toString('utf8', 0, size))
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    void reader.cancel().catch(() => {})
  }
}
