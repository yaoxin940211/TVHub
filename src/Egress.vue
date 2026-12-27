<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { Activity, History, Network, RefreshCw, Search, ChartColumn } from '@lucide/vue'
import { activities, routes, type ExitPage, type EvidencePage } from './shared/egress'
import ExitTopology from './ExitTopology.vue'
import SourceEvidence from './SourceEvidence.vue'
import { size } from './transfer-client'

const props = defineProps<{ api: (action: string) => Promise<ExitPage | EvidencePage> }>()
const sources = ref(false)
const data = shallowRef<ExitPage>()
const live = ref(true),
  days = ref('7'),
  q = ref(''),
  route = ref(''),
  kind = ref(''),
  switched = ref(false),
  page = ref(1)
const error = ref(''),
  loading = ref(false)
const pages = computed(() =>
  data.value ? Math.max(1, Math.ceil(data.value.total / data.value.pageSize)) : 1,
)
const format = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})
let timer = 0,
  version = 0
async function load() {
  clearTimeout(timer)
  const id = ++version
  if (sources.value) return
  loading.value = true
  const search = new URLSearchParams({
    period: live.value ? 'live' : days.value,
    q: q.value,
    kind: kind.value,
    route: route.value,
    switched: switched.value ? '1' : '0',
    page: String(page.value),
  })
  try {
    const result = (await props.api('egress?' + search)) as ExitPage
    if (id !== version) return
    data.value = result
    error.value = ''
    if (page.value > pages.value) page.value = pages.value
  } catch (e) {
    if (id === version) error.value = e instanceof Error ? e.message : '读取失败'
  } finally {
    if (id === version) {
      loading.value = false
      if (live.value && !document.hidden) timer = window.setTimeout(load, error.value ? 8000 : 2500)
    }
  }
}
function showRequests(realtime: boolean) {
  sources.value = false
  live.value = realtime
}
function wake() {
  clearTimeout(timer)
  if (!document.hidden && live.value) void load()
}
watch(
  [live, days, q, route, kind, switched],
  () => {
    page.value = 1
  },
  { flush: 'sync' },
)
watch([sources, live, days, q, route, kind, switched, page], () => {
  version++
  clearTimeout(timer)
  loading.value = true
  timer = window.setTimeout(load, 220)
})
onMounted(() => {
  document.addEventListener('visibilitychange', wake)
  void load()
})
onBeforeUnmount(() => {
  version++
  clearTimeout(timer)
  document.removeEventListener('visibilitychange', wake)
})
</script>
<template>
  <section class="egress">
    <div class="row heading">
      <h2><Network class="teal" :size="20" />出口监控</h2>
      <div class="modes">
        <button :aria-pressed="!sources && live" @click="showRequests(true)">
          <Activity :size="16" />实时
        </button>
        <button :aria-pressed="!sources && !live" @click="showRequests(false)">
          <History :size="16" />历史记录
        </button>
        <button :aria-pressed="sources" @click="sources = true"><ChartColumn :size="16" />片源统计</button>
        <button v-if="!sources" @click="load" :disabled="loading"><RefreshCw :size="15" />刷新</button>
      </div>
    </div>
    <SourceEvidence v-if="sources" :api="api" />
    <template v-else>
      <div class="filterbar">
        <select v-if="!live" v-model="days" aria-label="历史时间范围">
          <option value="1">近 24 小时</option>
          <option value="7">近 7 天</option>
          <option value="30">近 30 天</option>
        </select>
        <div class="query">
          <Search :size="16" /><input
            type="search"
            v-model="q"
            maxlength="120"
            aria-label="搜索片名或线路"
            placeholder="搜索片名、分集或线路"
          />
        </div>
        <select v-model="route" aria-label="筛选出口">
          <option value="">全部出口</option>
          <option v-for="(label, id) in routes" :key="id" :value="id">{{ label }}</option>
        </select>
        <select v-model="kind" aria-label="筛选请求类型">
          <option value="">全部类型</option>
          <option v-for="k in activities" :key="k">{{ k }}</option>
        </select>
        <button :aria-pressed="switched" @click="switched = !switched">仅看切换</button>
      </div>
      <p v-if="error" role="alert" class="alert">{{ error }}</p>
      <template v-if="data">
        <ExitTopology :data="data" :live="live" v-model="route" />
        <p class="sub">
          {{
            data.ranges
              ? '直连和代理分别表示首选和备用端口段，实际路径由路由器决定。'
              : '当前未启用媒体双出口，新请求归入默认出口。'
          }}仅统计上游响应体，缓存命中不重复计量。
        </p>
        <div class="panel records">
          <div class="row caption">
            <b>{{ live ? '最近 30 秒有活动' : '历史记录' }} · {{ data.total }} 条</b>
            <span class="sub">{{
              live ? '每 2.5 秒刷新 · 显示每条记录累计流量' : '按最后活动时间筛选 · 保留 30 天'
            }}</span>
          </div>
          <div v-if="data.rows.length" class="entry labels sub">
            <span>影片 / 线路</span><span>出口 / 最近源端口</span><span>选择原因 / 请求结果</span
            ><span>流量 / 请求数</span><span>最后活动</span>
          </div>
          <div v-for="r in data.rows" :key="r.id" class="entry">
            <div class="title">
              <b>{{ r.name }}</b><span class="sub">{{ r.kind }} · {{ r.line }}</span>
            </div>
            <div>
              <b :class="r.route">{{ routes[r.route] }}</b><span class="sub">{{
                r.port ? '端口 ' + r.port : '未取得端口'
              }}</span>
            </div>
            <div class="why">
              <span>{{ r.reason }}</span><span v-if="r.error" class="fail">{{ r.error }}</span
              ><span v-else class="sub">已收到响应</span>
            </div>
            <div>
              <b>{{ size(r.bytes) }}</b><span class="sub">{{ r.requests }} 次请求</span>
            </div>
            <time :datetime="new Date(r.updated).toISOString()" :title="'开始于 ' + format.format(r.start)">{{
              format.format(r.updated)
            }}</time>
          </div>
          <p class="empty sub" v-if="!data.rows.length">
            {{
              q || kind || route || switched
                ? '没有符合筛选条件的记录'
                : live
                  ? '最近 30 秒没有媒体回源请求'
                  : '所选时间内没有出口记录'
            }}
          </p>
          <div v-if="pages > 1" class="pager">
            <button :disabled="page <= 1" @click="page--">上一页</button>{{ page }} / {{ pages
            }}<button :disabled="page >= pages" @click="page++">下一页</button>
          </div>
        </div>
      </template>
      <p v-else-if="loading" role="status" class="sub">正在读取出口记录…</p>
    </template>
  </section>
</template>
<style scoped>
.egress {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 15px;
  font-variant-numeric: tabular-nums;
}
.heading,
.caption,
.modes,
.filterbar,
.pager {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.modes {
  gap: 6px;
}
button,
select,
input {
  font-size: 13px;
  border-radius: 8px;
  padding: 9px 12px;
  border: 1px solid #313640;
}
button[aria-pressed='true'] {
  background: var(--soft);
  color: var(--accent);
  border-color: #246356;
}
.query {
  position: relative;
  flex: 1 1 215px;
}
.query svg {
  position: absolute;
  left: 12px;
  top: 12px;
  color: var(--muted);
}
input {
  width: 100%;
  padding-left: 36px;
}
.primary {
  color: var(--accent);
  background: none;
  padding: 0;
}
.fallback,
.fail {
  color: #ffb881;
}
.default {
  color: #a6bfe8;
}
.caption,
.entry {
  padding: 16px 20px;
}
.entry,
.pager,
.empty {
  border-top: 1px solid var(--border);
}
.entry {
  display: grid;
  align-items: center;
  gap: 12px;
  grid-template-columns: 2fr 1.05fr 1.55fr 1fr 1.1fr;
  overflow-wrap: anywhere;
}
.entry div {
  display: grid;
  gap: 4px;
}
.labels {
  background: #101419;
  padding-block: 10px;
}
time {
  color: #bec8d5;
  font-size: 13px;
}
.pager,
.empty {
  justify-content: center;
  text-align: center;
  padding: 24px;
}
@media (max-width: 840px) {
  .entry {
    grid-template-columns: 1fr 1fr;
    gap: 14px;
  }
  .labels {
    display: none;
  }
  .title,
  .why {
    grid-column: 1/-1;
  }
  .why {
    grid-row: 3;
  }
  .why,
  .title {
    overflow-wrap: anywhere;
  }
  time {
    grid-column: 1/-1;
  }
  .caption,
  .entry {
    padding: 14px;
  }
  .filterbar > * {
    flex: auto;
  }
  .filterbar .query {
    flex-basis: 100%;
  }
  .filterbar {
    gap: 6px;
  }
  .filterbar button,
  select {
    padding-inline: 7px;
  }
}
</style>
