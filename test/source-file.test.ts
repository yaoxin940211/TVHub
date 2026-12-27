import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDatabase } from '../src/database.ts'
import { importSources } from '../src/import-sources.ts'
import { readSourceFile, sourceFile, type FileSource } from '../src/shared/source-file.ts'

const address = 'https://media.tvhub.test/list?match=a,b'
const entries: FileSource[] = [
  { kind: 'list', title: '直播,一组', address },
  { kind: 'epg', title: '节目单', address },
  { kind: 'vod', title: '片库', address: 'https://media.tvhub.test/catalog' },
  { kind: 'store', title: '多仓', address: 'https://media.tvhub.test/stores.json' },
]

test('来源文件只导出类型、名称、地址，保留逗号和参数，可读回四类来源', () => {
  const data = sourceFile(
    entries.map((row) => ({ ...row, id: 1, enabled: 0, error: '私有信息', sources: [2] })),
  )
  assert.deepEqual(JSON.parse(data), { version: 1, sources: entries })
  assert.deepEqual(readSourceFile(data, 'vod'), entries)
  assert.deepEqual(
    readSourceFile('\uFEFF直播,一组,' + address + '\r\n点播,片库,https://media.tvhub.test/catalog', 'store'),
    [{ ...entries[0], title: '一组' }, entries[2]],
  )
  assert.equal(readSourceFile(address, 'store')[0].kind, 'store')
  for (const text of [
    '',
    '{',
    '{}',
    '{"version":1,"sources":[null]}',
    '节目单,名称,file:///foo',
    'http://a:b@example.org',
  ]) {
    assert.throws(() => readSourceFile(text, 'list'))
  }
})

test('来源文件按类型与地址去重，保留已有名称和停用状态，不重复安排同步', () => {
  const db = openDatabase(':memory:', { defaults: false })
  try {
    const result = importSources(db, [...entries, ...entries])
    assert.deepEqual(result, { sources: [1, 2, 3], stores: [1], added: 4, skipped: 4 })
    db.exec('UPDATE sources SET enabled=0; UPDATE stores SET enabled=0')
    const renamed = entries.map((row) => ({ ...row, title: '改名', address: row.address + '#foo' }))
    assert.deepEqual(importSources(db, renamed), { sources: [], stores: [], added: 0, skipped: 4 })
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM sources WHERE enabled=0 AND title!='改名'").get()?.n,
      3,
    )
    assert.equal(db.prepare('SELECT title FROM stores WHERE enabled=0').get()?.title, '多仓')
  } finally {
    db.close()
  }
})

test('来源文件拒绝非法地址、本地文本、超量和无效输入，同批不写入', () => {
  const db = openDatabase(':memory:', { defaults: false })
  try {
    for (const row of [
      { kind: 'inline' },
      { kind: 'toString' },
      { address: 'http://127.0.0.1/test' },
      { address: 'file:///foo' },
      { title: 42 },
      { address: 'https://a:b@media.tvhub.test/x' },
    ]) {
      assert.throws(() => importSources(db, [entries[3], entries[0], { ...entries[2], ...row }]), /第 3 条/)
    }
    for (const value of [null, {}, [], Array(31).fill(entries[0])])
      assert.throws(() => importSources(db, value))
    for (const table of ['sources', 'stores'])
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 0)
  } finally {
    db.close()
  }
})
