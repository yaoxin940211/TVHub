<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Download, Upload, X } from '@lucide/vue'
import type { Source, Store } from './shared/admin'
import {
  batchSize,
  fileLimit,
  maxFileSources,
  readSourceFile,
  sourceFile,
  sourceIdentity,
  sourceKinds,
  type FileSource,
  type SourceKind,
} from './shared/source-file'

const props = defineProps<{
  mode: 'import' | 'export'
  api: (action: string, body: object) => Promise<{ added: number; skipped: number }>
  sources: Source[]
  stores: Store[]
  fallback: SourceKind
}>()
const emit = defineEmits<{ close: []; imported: [message: string] }>()
const importing = props.mode === 'import'
const modal = ref<HTMLDialogElement>()
onMounted(() => modal.value?.showModal())
const query = ref('')
const filter = ref<SourceKind | ''>('')
const busy = ref(false)
const error = ref('')
const progress = ref('')
const selected = ref(new Set<string>())
const fileRows = ref<FileSource[]>([])
const fileName = ref('')
const local = computed(() => {
  const entries = new Map<string, FileSource & { enabled: number }>()
  for (const item of [...props.sources, ...props.stores]) {
    const kind = 'kind' in item ? item.kind : 'store'
    if (!Object.hasOwn(sourceKinds, kind) || !item.address) continue
    const { title, address, enabled } = item
    entries.set(sourceIdentity(kind, address), { kind: kind as SourceKind, title, address, enabled })
  }
  return entries
})
const rows = computed(() => {
  const entries = importing ? fileRows.value : [...local.value.values()]
  const seen = new Set<string>()
  return entries.flatMap((entry) => {
    const key = sourceIdentity(entry.kind, entry.address)
    if (seen.has(key)) return []
    seen.add(key)
    const existing = local.value.get(key)
    return [{ entry, key, duplicate: importing && !!existing, disabled: !importing && !existing?.enabled }]
  })
})
const visible = computed(() =>
  rows.value.filter(
    ({ entry }) =>
      (!filter.value || filter.value === entry.kind) &&
      (entry.title + ' ' + entry.address).toLowerCase().includes(query.value.trim().toLowerCase()),
  ),
)
const available = computed(() => visible.value.filter((row) => !row.duplicate))
const chosen = computed(() => rows.value.filter((row) => !row.duplicate && selected.value.has(row.key)))
const checked = computed(() => available.value.filter((row) => selected.value.has(row.key)).length)
const skipped = computed(() => fileRows.value.length - rows.value.filter((row) => !row.duplicate).length)
function toggleAll() {
  const clear = checked.value === available.value.length
  for (const { key } of available.value) {
    if (clear) selected.value.delete(key)
    else selected.value.add(key)
  }
}
async function readFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  fileRows.value = []
  fileName.value = ''
  selected.value.clear()
  query.value = filter.value = error.value = progress.value = ''
  busy.value = true
  try {
    if (file.size > fileLimit) throw Error('文件过大，请分成 2 MB 以内的文件')
    fileRows.value = readSourceFile(await file.text(), props.fallback)
    fileName.value = file.name
    toggleAll()
  } catch (e) {
    error.value = (e as Error).message
    input.value = ''
  } finally {
    busy.value = false
  }
}
function download() {
  const blob = new Blob([sourceFile(chosen.value.map((row) => row.entry))], { type: 'application/json' })
  if (blob.size > fileLimit || chosen.value.length > maxFileSources) {
    error.value = '所选来源超过 2 MB 或 5000 条，请分次导出'
    return
  }
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = 'TVHub-来源.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  emit('close')
}
async function save() {
  if (busy.value || !chosen.value.length) return
  if (!importing) return download()
  const pending = chosen.value
  let added = 0
  let ignored = skipped.value
  busy.value = true
  error.value = ''
  try {
    for (let i = 0; i < pending.length; i += batchSize) {
      const batch = pending.slice(i, i + batchSize)
      progress.value = '正在导入 ' + (i + 1) + '–' + (i + batch.length) + ' / ' + pending.length
      const result = await props.api('add', { kind: 'file', sources: batch.map((row) => row.entry) })
      added += result.added
      ignored += result.skipped
      for (const row of batch) selected.value.delete(row.key)
    }
    emit('imported', '已添加 ' + added + ' 个来源，跳过 ' + ignored + ' 个重复来源')
  } catch (e) {
    error.value = progress.value + '，本批未完成。' + (e as Error).message
    progress.value = '已添加 ' + added + ' 个来源。可取消勾选有问题的来源后重试。'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <dialog
    ref="modal"
    class="panel transfer"
    aria-labelledby="transfer-title"
    @cancel.prevent="!busy && emit('close')"
  >
    <div class="row">
      <h2 id="transfer-title">
        <Upload v-if="importing" :size="19" /><Download v-else :size="19" />{{
          importing ? '导入来源' : '导出来源'
        }}
      </h2>
      <button aria-label="关闭" :disabled="busy" @click="emit('close')"><X :size="20" /></button>
    </div>
    <template v-if="importing">
      <p class="sub">
        选择 TVHub 来源 JSON 或 UTF-8 订阅 TXT。纯地址按{{
          sourceKinds[fallback]
        }}导入。新增来源会自动启用并联网同步，请只导入可信来源。
      </p>
      <label class="picker">
        <input
          type="file"
          aria-label="选择来源文件"
          accept=".json,.txt"
          :disabled="busy"
          @change="readFile"
        />
        <span class="secondary">选择来源文件</span>
        <span class="sub">{{ fileName || 'JSON 或 TXT，最大 2 MB' }}</span>
      </label>
    </template>
    <p v-else class="sub">
      仅分享在线来源的类型、名称和完整地址。<strong>文件为明文，请检查路径和参数中是否有私人令牌。</strong>
    </p>
    <template v-if="rows.length">
      <div class="filters-line">
        <input type="search" v-model="query" placeholder="搜索名称或地址" aria-label="搜索来源" />
        <select v-model="filter" aria-label="筛选类型">
          <option value="">全部类型</option>
          <option v-for="(name, kind) in sourceKinds" :key="kind" :value="kind">{{ name }}</option>
        </select>
      </div>
      <div class="row counts">
        <label
          ><input
            type="checkbox"
            :disabled="busy || !available.length"
            :checked="!!checked && checked === available.length"
            :indeterminate="checked > 0 && checked < available.length"
            @change="toggleAll"
          />全选当前列表</label
        >
        <span v-if="importing && skipped">跳过 {{ skipped }} 条重复</span>
        <button class="teal" :disabled="busy || !selected.size" @click="selected.clear()">清空选择</button>
      </div>
      <div class="entries">
        <label v-for="{ entry, key, duplicate, disabled } in visible" :key="key" :class="{ duplicate }">
          <input
            type="checkbox"
            v-model="selected"
            :value="key"
            :disabled="busy || duplicate"
            :aria-label="entry.title"
          />
          <span>
            <b>{{ entry.title }}</b> <small>{{ sourceKinds[entry.kind] }}</small>
            <small v-if="duplicate">已存在</small><small v-else-if="disabled">已停用</small>
            <strong v-if="entry.address.includes('?')"> 含参数</strong>
            <span class="sub address" dir="ltr">{{ entry.address }}</span>
          </span>
        </label>
        <p v-if="!visible.length" class="sub">没有匹配的来源</p>
      </div>
    </template>
    <p v-else-if="!importing" class="sub">暂无可导出的在线来源</p>
    <p v-if="progress" role="status" class="sub">{{ progress }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <div class="row">
      <span>已选 {{ chosen.length }} 条</span>
      <button class="confirm" :disabled="busy || !chosen.length" @click="save">
        {{ importing ? '确认导入' : '下载文件' }}
      </button>
    </div>
  </dialog>
</template>

<style scoped>
.transfer {
  color: inherit;
  width: min(94vw, 680px);
  max-height: 90dvh;
  padding: clamp(16px, 3vw, 26px);
}
.transfer[open] {
  display: flex;
  flex-direction: column;
  gap: 15px;
}
.transfer::backdrop {
  background: #000a;
}
h2 svg,
input[type='checkbox'] {
  color: var(--accent);
  accent-color: var(--accent);
}
input[type='checkbox'] {
  width: 17px;
  height: 17px;
  margin: 2px 0;
  flex: none;
}
p.sub {
  margin: 0;
  line-height: 1.7;
}
strong,
[role='alert'] {
  color: #ffbf93;
  font-size: 13px;
  font-weight: 500;
}
.filters-line,
label {
  display: flex;
  gap: 10px;
  align-items: center;
}
.filters-line input {
  flex: 1;
}
.picker {
  position: relative;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.picker input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
  cursor: pointer;
}
.picker .secondary {
  flex: none;
}
.picker:focus-within .secondary {
  border-color: var(--accent);
}
.counts {
  font-size: 13px;
  flex-wrap: wrap;
  gap: 6px;
}
.entries {
  overflow: auto;
  min-height: 80px;
  border-block: 1px solid var(--border);
}
.entries label {
  align-items: flex-start;
  padding: 12px 5px;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.entries label + label {
  border-top: 1px solid var(--border);
}
.entries label:hover {
  background: #1c2129;
}
.entries label:has(:checked) {
  background: var(--soft);
}
input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.duplicate {
  opacity: 0.65;
}
.address {
  display: block;
  margin-top: 4px;
  color: #abb5c3;
}
small {
  margin-left: 5px;
}
.confirm {
  color: #08271f;
  background: var(--accent);
  font-weight: 650;
  padding: 11px 20px;
  border-radius: 8px;
}
</style>
