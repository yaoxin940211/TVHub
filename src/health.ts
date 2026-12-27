// 只用于后台检测。订阅可能把港澳台归入「地方」，也可能没有分组。
export function domesticChannel(stream: { name: string; category: string; line: string; url: string }) {
  const { name, category, line, url } = stream
  if (/\.cn\.?$/.test(new URL(url).hostname) || /^(CCTV|CGTN|央视)/i.test(name)) return true
  if (
    category === '国际' ||
    /港澳|港台|香港|澳门|澳門|[台臺][湾灣]|海外|境外|国外|国际|凤凰|鳳凰|翡翠台|TVB/i.test(name + ' ' + line)
  )
    return false
  if (['央视', '卫视', '地方'].includes(category) || /国内|中国|大陆/.test(line)) return true
  return (
    /^(北京|天津|河北|山西|内蒙古|辽宁|吉林|黑龙江|上海|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|广西|海南|重庆|四川|贵州|云南|西藏|陕西|甘肃|青海|宁夏|新疆)/.test(
      name,
    ) || /[\p{Script=Han}](卫视|新闻综合|频道|电视台)$/u.test(name)
  )
}

export function recheckDelay(error: string, failures: number, frequent = false) {
  const minute = 60000
  if (!error) return (frequent ? 20 : 120) * minute
  if (failures >= 6) return 3 * 1440 * minute
  if (/过期|已结束|HTTP (404|410)|仅支持公网|无效的 HTTP/.test(error)) return 1440 * minute
  return [10, 10, 60, 180, 360, 1440][Math.max(1, failures)] * minute
}
export type ProgramSlot = { start: number; end: number; title: string }
// Prefer the best-matched (tvg-id or normalized name), earlier source.
// Ignore repeats and overlapping entries rather than interleaving two guides.
export function mergeSchedule<T extends ProgramSlot>(prioritized: T[]) {
  const chosen: T[] = []
  for (const p of prioritized) {
    if (p.end <= p.start) continue
    let low = 0,
      high = chosen.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (chosen[mid].start < p.start) low = mid + 1
      else high = mid
    }
    if ((low > 0 && chosen[low - 1].end > p.start) || (low < chosen.length && chosen[low].start < p.end))
      continue
    chosen.splice(low, 0, p)
  }
  return chosen
}
export function cleanChannel(input: string) {
  let text = input
    .normalize('NFKC')
    .trim()
    .replace(
      /\s*(?:\[\S[^\]]*\]|\(\d+p\)|\s*\b(?:HD|FHD|UHD)\b|[\s-]+(?:4K|8K|1080[Pp]|720[Pp]|HEVC|HDR|H\.26[45])|超高清|高清|标清)+\s*$/gi,
      '',
    )
    .trim()
  const aliases: Record<string, string> = {
    东方卫视: '东方卫视',
    上海东方卫视: '东方卫视',
    上海卫视: '东方卫视',
    湖南电视台卫视频道: '湖南卫视',
    福建东南卫视: '东南卫视',
    福建卫视: '东南卫视',
    广东南方卫视: '南方卫视',
    深圳电视台卫视频道: '深圳卫视',
    北京电视台卫视频道: '北京卫视',
    BTV北京卫视: '北京卫视',
    BTV卫视: '北京卫视',
    芒果卫视: '湖南卫视',
    江苏电视台卫视频道: '江苏卫视',
    浙江电视台卫视频道: '浙江卫视',
    TVB翡翠台: '翡翠台',
    央视综合: 'CCTV-1',
  }
  text = text
    .replace(/^(?:央视|中央(?:电视台)?)[ -]?(\d{1,2})套?/, 'CCTV-$1')
    .replace(
      /^(?:央视|中央(?:电视台)?)(?:频道)?(综合|财经|综艺|中文国际|体育赛事|体育|电影|国防军事|电视剧|纪录|科教|戏曲|社会与法|新闻|少儿|音乐|奥林匹克|农业农村)(?:频道)?$/,
      (_, label) => {
        const names = [
          '',
          '综合',
          '财经',
          '综艺',
          '中文国际',
          '体育',
          '电影',
          '国防军事',
          '电视剧',
          '纪录',
          '科教',
          '戏曲',
          '社会与法',
          '新闻',
          '少儿',
          '音乐',
          '奥林匹克',
          '农业农村',
        ]
        return 'CCTV-' + (label === '体育赛事' ? '5+' : names.indexOf(label))
      },
    )
  const cctv = text.match(
    /^CCTV[\s-]?0?(\d{1,2})([+]|PLUS|4K|K)?(?:[\s-]*(?:综合|财经|综艺|中文国际|体育赛事|体育|电影|国防军事|电视剧|纪录|科教|戏曲|社会与法|新闻|少儿|音乐|奥林匹克|农业农村|HD|频道))*$/i,
  )
  if (cctv) return 'CCTV-' + cctv[1] + (cctv[2]?.toUpperCase().replace('PLUS', '+') || '')
  return (Object.hasOwn(aliases, text) ? aliases[text] : text).slice(0, 90)
}
