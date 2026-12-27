import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emptyLibraryMessage } from '../src/use-vod-library.ts'

test('搜索已返回空结果时，后台同步不再让片库一直显示加载中', () => {
  const state = { busy: false, syncing: true, category: '全部', q: '星海', view: 0 }
  assert.equal(emptyLibraryMessage({ ...state, busy: true }), '正在加载片库…')
  assert.equal(emptyLibraryMessage(state), '本地暂无匹配影片。片库正在同步，结果会自动刷新。')
  assert.equal(emptyLibraryMessage({ ...state, syncing: false }), '本地暂无匹配影片，可在管理后台按片名补采')
  assert.equal(emptyLibraryMessage({ ...state, q: '' }), '片库同步中，影片入库后会自动显示')
  assert.equal(emptyLibraryMessage({ ...state, q: '', view: 1 }), '这里暂时没有影片')
  assert.equal(emptyLibraryMessage({ ...state, category: '里番' }), '里番暂无匹配影片')
})
