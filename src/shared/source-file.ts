export const sourceKinds = { list: '直播', epg: '节目单', vod: '点播', store: '多仓' }
export type SourceKind = keyof typeof sourceKinds
export type FileSource = { kind: SourceKind; title: string; address: string }
export const fileLimit = 2 * 1024 * 1024
export const maxFileSources = 5000
export const batchSize = 30

export function sourceIdentity(kind: string, address: string) {
  try {
    const url = new URL(address)
    url.hash = ''
    return kind + ' ' + url.href
  } catch {
    return kind + ' ' + address
  }
}

export function fileEntry(input: unknown, index: number): FileSource {
  const { kind, title, address } = (input ?? {}) as Partial<FileSource>
  if (
    typeof kind !== 'string' ||
    !Object.hasOwn(sourceKinds, kind) ||
    typeof title !== 'string' ||
    !title.trim() ||
    title.trim().length > 80 ||
    typeof address !== 'string' ||
    !/^https?:\/\/\S+$/i.test(address.trim())
  )
    throw Error('第 ' + (index + 1) + ' 条来源的类型、名称或地址无效')
  try {
    const url = new URL(address.trim())
    if (url.username || url.password || url.href.length > 4096) throw Error()
    url.hash = ''
    return { kind, title: title.trim(), address: url.href }
  } catch {
    throw Error('第 ' + (index + 1) + ' 条来源地址无效')
  }
}

// Only these three fields belong in a shared file, even when passed full admin records.
export function sourceFile(rows: FileSource[]) {
  return JSON.stringify(
    { version: 1, sources: rows.map(({ kind, title, address }) => ({ kind, title, address })) },
    null,
    2,
  )
}

export function readSourceFile(text: string, fallback: SourceKind) {
  const body = text.trim()
  let rows: unknown[]
  if (body.startsWith('{') || body.startsWith('[')) {
    let data
    try {
      data = JSON.parse(body)
    } catch {
      throw Error('JSON 文件损坏，请重新导出')
    }
    if (data.version !== 1 || !Array.isArray(data.sources)) throw Error('请选择 TVHub 导出的来源文件')
    rows = data.sources
  } else {
    rows = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line, i) => {
        const parts = /^(直播|节目单|点播|多仓)[,，]([^,，]+)[,，](.+)$/.exec(line)
        if (parts)
          return {
            kind: Object.keys(sourceKinds).find((k) => sourceKinds[k as SourceKind] === parts[1]),
            title: parts[2],
            address: parts[3],
          }
        try {
          return { kind: fallback, title: new URL(line).hostname, address: line }
        } catch {
          throw Error('第 ' + (i + 1) + ' 条来源格式错误，请使用“类型,名称,地址”')
        }
      })
  }
  if (!rows.length) throw Error('文件中没有来源')
  if (rows.length > maxFileSources) throw Error('每个文件最多 5000 个来源')
  return rows.map(fileEntry)
}
