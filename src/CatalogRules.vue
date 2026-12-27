<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ListFilter, Search, SlidersHorizontal } from '@lucide/vue'
import { isAdult } from './adult'
import type { Source } from './shared/admin'
import {
  cleanWords,
  maxWordLength,
  maxWords,
  type RuleSettings,
  type RuleMode,
  type CatalogRule,
  type RulePage,
} from './shared/vod-rules'

const props = defineProps<{
  api: (action: string, body?: object) => Promise<any>
  sources: Source[]
  showAdult: boolean
  locked: boolean
}>()
const emit = defineEmits<{ changed: [] }>()
const tabs = ['片源黑白名单', '单片例外', '关键词屏蔽'] as const
const tab = ref<(typeof tabs)[number]>(tabs[0])
const settings = ref<RuleSettings>()
const busy = ref(false),
  error = ref(''),
  notice = ref('')
const locked = computed(() => busy.value || props.locked)
const sourceName = ref(''),
  modeFilter = ref('all')
const filmName = ref(''),
  query = ref(''),
  page = ref(1)
const results = ref<RulePage>()
const draft = ref(''),
  matched = ref<number>()
const words = computed(() => cleanWords(draft.value.split(/[\r\n,，、;；]+/)))
const dirty = computed(() => JSON.stringify(words.value) !== JSON.stringify(settings.value?.words))
const invalid = computed(
  () => words.value.length > maxWords || words.value.some((w) => w.length > maxWordLength),
)
const sources = computed(() => {
  const modes = new Map(settings.value?.sources.map((r) => [r.source, r.mode]))
  const term = sourceName.value.trim().toLowerCase()
  return props.sources
    .filter((s) => s.kind === 'vod')
    .map((s) => ({ ...s, mode: modes.get(s.id) || 'auto', flagged: isAdult(s.title, '', '', '') }))
    .filter(
      (s) =>
        (s.title.toLowerCase().includes(term) || String(s.id) === term) &&
        (modeFilter.value === 'all' || s.mode === modeFilter.value),
    )
    .sort((a, b) => Number(b.flagged) - Number(a.flagged) || a.id - b.id)
})
function readMode(event: Event) {
  const field = event.target as HTMLSelectElement
  const value = field.value as RuleMode
  // Wait for the server before committing the selection to the control.
  field.value = field.dataset.mode!
  return value
}
async function run(fn: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = notice.value = ''
  try {
    await fn()
  } catch (e) {
    error.value = e instanceof Error ? e.message : '操作失败，请重试'
  } finally {
    busy.value = false
  }
}
function init() {
  return run(async () => {
    const data: RuleSettings = await props.api('vod-rules')
    settings.value = data
    draft.value = data.words.join('\n')
  })
}
async function search(q: string, to: number) {
  const params = new URLSearchParams({ q, page: String(to) })
  const data: RulePage = await props.api('vod-rules/films?' + params)
  if (!q && !data.items.length && to > 1) return search(q, to - 1)
  page.value = to
  query.value = q
  results.value = data
}
function clearSearch() {
  filmName.value = ''
  void run(() => search('', 1))
}
function changeTab(name: (typeof tabs)[number]) {
  tab.value = name
  notice.value = error.value = ''
  if (name === tabs[1]) void run(() => search(query.value, 1))
}
function save(rule: CatalogRule) {
  if (locked.value) return
  if (
    rule.kind === 'source' &&
    rule.mode === 'show' &&
    !confirm('将这个片源加入白名单？所有设备都能看到该来源的影片，包括成人影片。单片例外仍优先。')
  )
    return
  return run(async () => {
    const data: RuleSettings = await props.api('vod-rules', rule)
    settings.value = data
    if (rule.kind === 'keywords') draft.value = data.words.join('\n')
    emit('changed')
    notice.value = '规则已保存，刷新观看页面即可看到变化。'
    if (rule.kind === 'film') await search(query.value, page.value)
  })
}
function preview() {
  return run(async () => {
    const data = await props.api('vod-rules/preview', { kind: 'keywords', words: words.value })
    matched.value = data.matched
  })
}
watch(draft, () => {
  matched.value = undefined
  if (!busy.value) notice.value = ''
})
watch(
  () => props.showAdult,
  () => {
    if (tab.value === tabs[1]) void run(() => search(query.value, page.value))
  },
)
onMounted(init)
</script>

<template>
  <section class="panel rules" aria-label="自定义过滤规则">
    <h2><SlidersHorizontal class="teal" :size="19" />自定义过滤规则</h2>
    <p class="sub">优先顺序为单片例外、片源黑白名单、关键词屏蔽、自动识别。选择“跟随规则”可取消手动设置。</p>
    <div class="tabs">
      <button
        v-for="name in tabs"
        :key="name"
        type="button"
        :aria-pressed="tab === name"
        :disabled="locked || !settings"
        @click="changeTab(name)"
      >
        {{ name }}
      </button>
    </div>
    <p v-if="error" role="alert" class="bad">
      {{ error }} <button v-if="!settings" class="teal" @click="init">重试</button>
    </p>
    <p v-if="busy" role="status" class="sub">正在处理片库…</p>
    <p v-else-if="notice" role="status" class="teal">{{ notice }}</p>
    <template v-if="settings">
      <template v-if="tab === tabs[0]">
        <p class="sub">
          黑名单隐藏该片源的线路。白名单放行该片源的全部影片，包括成人影片。停用的片源仍不可用。
        </p>
        <div class="toolbar">
          <div class="field">
            <Search :size="16" /><input
              type="search"
              v-model="sourceName"
              aria-label="搜索点播源"
              placeholder="输入片源名或编号"
            />
          </div>
          <select v-model="modeFilter" aria-label="筛选片源规则">
            <option value="all">全部片源</option>
            <option value="hide">黑名单</option>
            <option value="show">白名单</option>
            <option value="auto">跟随规则</option>
          </select>
        </div>
        <div class="entries">
          <div v-for="s in sources" :key="s.id" class="entry">
            <div>
              <strong>{{ s.title }}</strong>
              <small
                >#{{ s.id }} · {{ s.count.toLocaleString() }} 条记录<span v-if="!s.enabled"> · 已停用</span
                ><span v-if="s.flagged" class="warn"> · 疑似成人片源</span></small
              >
            </div>
            <select
              :aria-label="s.title + ' 的片源规则'"
              :value="s.mode"
              :data-mode="s.mode"
              :disabled="locked"
              @change="save({ kind: 'source', source: s.id, mode: readMode($event) })"
            >
              <option value="auto">跟随规则</option>
              <option value="hide">黑名单</option>
              <option value="show">白名单</option>
            </select>
          </div>
          <p v-if="!sources.length" class="empty sub">没有符合条件的点播源</p>
        </div>
      </template>
      <template v-else-if="tab === tabs[1]">
        <p class="sub">
          按片名搜索本机片库，包括已隐藏的影片。同名影片按年份和大类区分，每条例外适用于所有已启用的来源。
        </p>
        <form class="toolbar" @submit.prevent="run(() => search(filmName.trim(), 1))">
          <div class="field">
            <Search :size="16" /><input
              type="search"
              v-model="filmName"
              maxlength="120"
              aria-label="搜索片库影片"
              placeholder="输入片名，查找漏判或误判"
            />
          </div>
          <button class="submit" :disabled="locked">搜索影片</button>
        </form>
        <div class="summary">
          <b>{{ query ? '“' + query + '”的搜索结果' : '已设置的例外' }}</b><button
            class="teal"
            v-if="query"
            :disabled="locked"
            @click="clearSearch"
          >
            查看全部例外
          </button>
        </div>
        <div v-if="results" class="entries">
          <div v-for="f in results.items" :key="f.film" class="entry">
            <div>
              <strong>{{ f.name }}</strong>
              <small
                >{{ f.year || '年份未知' }} · {{ f.category }} ·
                {{ f.visible ? '片库可见' : '片库不可见' }}</small
              >
              <details v-if="f.reasons.length">
                <summary>查看生效规则</summary>
                <p v-for="(line, i) in f.reasons" :key="i">{{ line.source }} · {{ line.reason }}</p>
              </details>
              <span v-else class="sub">影片已下架</span>
            </div>
            <select
              :aria-label="f.name + ' ' + f.year + ' 的单片规则'"
              :value="f.mode"
              :data-mode="f.mode"
              :disabled="locked"
              @change="save({ kind: 'film', film: f.film, mode: readMode($event) })"
            >
              <option value="auto">跟随规则</option>
              <option value="hide">始终隐藏</option>
              <option value="show">始终显示</option>
            </select>
          </div>
          <p v-if="!results.items.length" class="empty sub">
            {{ query ? '没有匹配的影片' : '暂无例外。搜索影片后可以设置始终隐藏或始终显示。' }}
          </p>
          <div v-if="page > 1 || results.more" class="pager">
            <button :disabled="locked || page <= 1" @click="run(() => search(query, page - 1))">上一页</button
            >第 {{ page }} 页<button
              :disabled="locked || !results.more"
              @click="run(() => search(query, page + 1))"
            >
              下一页
            </button>
          </div>
        </div>
      </template>
      <template v-else>
        <p class="sub">
          片名、分类或备注包含任一关键词就隐藏该线路。每行一个词，也可用逗号分隔。英文字母不区分大小写。
        </p>
        <textarea
          v-model="draft"
          aria-label="屏蔽关键词"
          :disabled="locked"
          rows="5"
          maxlength="5000"
          placeholder="输入要屏蔽的关键词"
        ></textarea>
        <div class="summary sub" :class="{ bad: invalid }">
          <span>{{ words.length }} / {{ maxWords }} 个关键词，每个最多 {{ maxWordLength }} 个字符</span>
          <button
            v-if="dirty"
            type="button"
            class="teal"
            :disabled="locked"
            @click="draft = settings.words.join('\n')"
          >
            撤销编辑
          </button>
        </div>
        <p v-if="matched !== undefined" class="sub" role="status">
          本机片库共命中 <b class="teal">{{ matched }}</b> 部影片。实际隐藏数量还取决于其他线路和手动规则。
        </p>
        <div class="buttons">
          <button class="outline" :disabled="locked || invalid || !words.length" @click="preview">
            <ListFilter :size="16" />预览命中
          </button>
          <button
            class="submit"
            :disabled="locked || invalid || !dirty"
            @click="save({ kind: 'keywords', words })"
          >
            {{ words.length || !dirty ? '保存关键词' : '清空关键词' }}
          </button>
        </div>
      </template>
    </template>
  </section>
</template>
<style scoped>
.rules {
  padding: clamp(16px, 3vw, 30px);
  overflow-wrap: anywhere;
}
.rules h2 {
  display: flex;
  align-items: center;
}
.rules p {
  margin: 12px 0;
  line-height: 1.65;
}
.tabs,
.toolbar,
.entry,
.summary,
.buttons,
.pager,
.field {
  display: flex;
  align-items: center;
  gap: 10px;
}
.tabs {
  margin: 20px 0 14px;
  gap: 24px;
  border-bottom: 1px solid #303641;
}
.tabs button {
  min-height: 42px;
  margin-bottom: -1px;
  color: #abb5c4;
  border-bottom: 2px solid transparent;
  font-weight: 600;
}
.tabs button[aria-pressed='true'] {
  color: var(--accent);
  border-color: var(--accent);
}
.toolbar {
  margin: 16px 0;
  flex-direction: row;
}
.field {
  position: relative;
  flex: 1;
  min-width: 0;
}
.field svg {
  position: absolute;
  left: 12px;
  color: #97a0b0;
}
.field input {
  width: 100%;
  padding-left: 36px;
}
.entry,
.summary {
  justify-content: space-between;
}
.summary {
  flex-wrap: wrap;
  margin: 12px 0;
}
.entry {
  padding: 14px 0;
  border-top: 1px solid var(--border);
}
details {
  margin-top: 6px;
  font-size: 13px;
  color: #b5c0ce;
}
summary {
  color: var(--accent);
  cursor: pointer;
}
.rules details p {
  margin: 4px 0;
}
.entry strong {
  font-size: 15px;
}
.entry small {
  display: block;
  color: #9aa6b5;
  font-size: 13px;
  margin-top: 4px;
}
.entry select,
.toolbar select {
  width: 116px;
  flex-shrink: 0;
}
select[data-mode='hide'],
.warn,
.bad {
  color: #ffb393;
}
select[data-mode='show'] {
  color: var(--accent);
}
select option {
  color: white;
}
.buttons {
  justify-content: flex-end;
  margin-top: 18px;
}
.submit,
.outline,
.pager button {
  padding: 10px 16px;
  border-radius: 8px;
  min-height: 42px;
  font-weight: 600;
}
.submit {
  background: var(--accent);
  color: #08271f;
}
.outline,
.pager button {
  border: 1px solid #3d4654;
}
.pager {
  justify-content: center;
  margin-top: 14px;
}
textarea {
  display: block;
  width: 100%;
  resize: vertical;
  margin-top: 14px;
}
.empty {
  text-align: center;
  padding: 24px 0;
}
@media (max-width: 550px) {
  .tabs {
    gap: 0;
    justify-content: space-between;
    font-size: 13px;
  }
  .entry select,
  .toolbar select {
    width: 100px;
    padding-inline: 7px;
  }
  .toolbar .submit,
  .buttons button {
    padding-inline: 10px;
  }
}
</style>
