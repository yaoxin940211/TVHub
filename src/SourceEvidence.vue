<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { LockKeyhole, RefreshCw, Search } from '@lucide/vue'
import {
  categories,
  categoryCount,
  routes,
  sourceFilters,
  type EvidencePage,
  type ExitPage,
} from './shared/egress'

const props = defineProps<{ api: (action: string) => Promise<ExitPage | EvidencePage> }>()
const data = shallowRef<EvidencePage>()
const query = ref('')
const selected = ref<keyof typeof sourceFilters | ''>('')
const page = ref(1)
const error = ref('')
const loading = ref(false)
const pages = computed(() => (data.value ? Math.ceil(data.value.total / data.value.pageSize) : 0))
const time = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})
const status = (ok: number, deny: number) => (deny && deny >= ok ? '地区限制' : ok ? '已收到数据' : '未确认')
let timer = 0
let version = 0
async function load() {
  clearTimeout(timer)
  const id = ++version
  loading.value = true
  const params = new URLSearchParams({ q: query.value, category: selected.value, page: String(page.value) })
  try {
    const result = await props.api('egress/sources?' + params)
    if (id !== version) return
    if (!('counts' in result) || !('direct' in result.counts)) throw Error('请重启 TVHub 后查看新版片源统计')
    data.value = result
    error.value = ''
    if (page.value > Math.max(1, pages.value)) page.value = Math.max(1, pages.value)
  } catch (e) {
    if (id === version) error.value = e instanceof Error ? e.message : '读取失败'
  } finally {
    if (id === version) loading.value = false
  }
}
watch(
  [query, selected],
  () => {
    page.value = 1
  },
  { flush: 'sync' },
)
watch([query, selected, page], () => {
  version++
  clearTimeout(timer)
  timer = window.setTimeout(load, 200)
})
onMounted(load)
onBeforeUnmount(() => {
  version++
  clearTimeout(timer)
})
</script>
<template>
  <section class="sources" aria-label="片源统计">
    <div class="tools">
      <div class="source-query">
        <Search :size="16" />
        <input
          type="search"
          v-model="query"
          maxlength="120"
          placeholder="搜索片名、线路或域名"
          aria-label="搜索片名、线路或域名"
        />
      </div>
      <button @click="load" :disabled="loading"><RefreshCw :size="15" />刷新</button>
    </div>
    <p v-if="error" class="alert" role="alert">{{ error }}</p>
    <template v-if="data">
      <div class="counts">
        <button
          v-for="(label, key) in sourceFilters"
          :key="key"
          :class="key"
          :aria-pressed="selected === key"
          @click="selected = selected === key ? '' : key"
        >
          <span><LockKeyhole v-if="key === 'restricted'" :size="14" aria-hidden="true" />{{ label }}</span>
          <strong>{{ categoryCount(data.counts, key) }}</strong>
        </button>
      </div>
      <p class="sub">
        近 24
        小时按影片或频道、线路和入口域名统计。只要一边收到数据，就会显示该出口可用。两边都没有确认成功，才显示待确认。
        点击分类筛选，再点一次显示全部。
      </p>
      <div class="panel">
        <div class="heading">
          <b>{{ selected ? sourceFilters[selected] : '全部片源' }} · {{ data.total }} 条</b>
          <span class="sub">域名偏好最多保留 24 小时</span>
        </div>
        <div v-for="r in data.rows" :key="JSON.stringify([r.name, r.line, r.host])" class="source">
          <div class="title">
            <b>{{ r.name }}</b><span class="sub">{{ r.line }} · {{ r.host }}</span>
          </div>
          <div>
            <b :class="r.category">{{ categories[r.category] }}</b><span class="sub">{{
              r.preferred ? '域名优先' + routes[r.preferred] : '常规顺序'
            }}</span>
          </div>
          <div class="results">
            <span :class="{ deny: r.denyDirect && r.denyDirect >= r.direct }"
              >直连 · {{ status(r.direct, r.denyDirect) }}</span
            >
            <span :class="{ deny: r.denyProxy && r.denyProxy >= r.proxy }"
              >代理 · {{ status(r.proxy, r.denyProxy) }}</span
            >
          </div>
          <time class="sub" :datetime="new Date(r.updated).toISOString()"
            >最近 {{ time.format(r.updated) }}</time
          >
        </div>
        <p class="empty sub" v-if="!data.rows.length">
          {{
            selected || query
              ? '没有符合筛选条件的片源'
              : '暂无双出口记录。播放、下载或检测片源后可在这里查看。'
          }}
        </p>
        <div v-if="pages > 1" class="pager">
          <button :disabled="page <= 1" @click="page--">上一页</button>{{ page }} / {{ pages }}
          <button :disabled="page >= pages" @click="page++">下一页</button>
        </div>
      </div>
      <p class="sub">
        只有同一次请求一边明确提示地区限制、另一边收到数据，才标为必须直连或必须代理。统计不会额外测试另一出口。收到数据不能保证整部影片都能播放。
      </p>
    </template>
    <p v-else-if="loading" class="sub" role="status">正在读取片源统计…</p>
  </section>
</template>
<style scoped>
.sources,
.counts,
.source,
.source div {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.tools,
.heading,
.pager {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.source-query {
  position: relative;
  flex: 1 1 175px;
}
.source-query svg {
  position: absolute;
  top: 12px;
  left: 12px;
  color: var(--muted);
}
button,
input {
  font-size: 13px;
  border-radius: 8px;
  padding: 9px 12px;
  border: 1px solid #313640;
}
input {
  width: 100%;
  padding-left: 36px;
}
.counts {
  grid-template-columns: repeat(5, minmax(0, 1fr));
}
.counts button span {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.counts button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
  background: #141820;
  border-top: 2px solid currentColor;
  padding: 12px 16px;
}
.counts button[aria-pressed='true'] {
  border-color: currentColor;
  background: #232b36;
}
.counts strong {
  font-size: 21px;
}
.direct,
.primary {
  color: var(--accent);
}
.proxy,
.fallback,
.deny {
  color: #ffb881;
}
.both {
  color: #a6bfe8;
}
.restricted {
  color: #e6b7ff;
}
.unknown {
  color: #bcc3cc;
}
.heading,
.source,
.pager {
  padding: 16px 20px;
}
.source,
.pager,
.empty {
  border-top: 1px solid var(--border);
}
.source {
  grid-template-columns: 2fr 1fr 1.25fr 1fr;
  align-items: center;
  overflow-wrap: anywhere;
}
.source div {
  gap: 4px;
}
.results,
time {
  font-size: 13px;
}
.empty,
.pager {
  padding: 24px;
  text-align: center;
  justify-content: center;
}
.sub {
  line-height: 1.6;
}
@media (max-width: 940px) {
  .counts,
  .source {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 9px;
  }
  .counts button:last-child,
  .source .title,
  time {
    grid-column: 1/-1;
  }
  .heading,
  .source,
  .counts button {
    padding: 12px;
  }
}
</style>
