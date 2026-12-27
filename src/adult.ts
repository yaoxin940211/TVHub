// 旧库只保留合并后的类型标签，来源名和片名也要参与识别。
const adultType =
  /伦理|倫理|情色|成人|理论|理論|里番|裏番|三级|三級|福利|写真|寫真|色情|激情片|AV片|R[- ]?18|18[禁+]|十八禁/i
const adultName =
  /18[禁+]|十八禁|成人(?:影片?|视频|动漫|动画|专区)|情色片|三级片|三級片|里番|裏番|无码|無碼|巨乳|爆乳|淫乱|淫亂|乱伦|亂倫|AV女优|AV女優|色情片|\bR-?18\b/i

export function adultCategory(type: string) {
  return adultType.test(type.normalize('NFKC'))
}

export function isAdult(source: string, name: string, genre: string, remark: string) {
  const title = source.normalize('NFKC').replace(/\s/g, '')
  return (
    /^(精品|大地)[|┃]采集$/.test(title) ||
    /成人|情色|色情|里番|裏番|18禁|十八禁|无码|無碼|番号|AV资源/i.test(title) ||
    adultCategory(genre) ||
    adultName.test((name + ' ' + remark).normalize('NFKC'))
  )
}
