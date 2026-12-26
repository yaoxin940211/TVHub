<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, shallowRef } from 'vue'
import {
  Activity,
  ArrowDownToLine,
  Stethoscope,
  MonitorPlay,
  Radio,
  Database,
  HardDrive,
  RefreshCw,
} from '@lucide/vue'
import type { Snapshot, Checks } from './monitor'
import type { ProbeResult } from './quality'
import { size, duration } from './transfer-client'

const props = defineProps<{ api: (action: string, body?: object) => Promise<any> }>()
const data = shallowRef<Snapshot>(),
  error = ref(''),
  checking = ref(false),
  checks = ref<Checks>(),
  checkingId = ref(0)
const tests = ref<Record<number, string>>({})
let timer = 0,
  closed = false,
  pending = false
async function load() {
  if (closed || pending) return
  clearTimeout(timer)
  pending = true
  try {
    data.value = await props.api('runtime')
    error.value = ''
  } catch (e: any) {
    error.value = e.message
  } finally {
    pending = false
    if (!closed && !document.hidden) timer = window.setTimeout(load, error.value ? 8000 : 2500)
  }
}
function wake() {
  if (!document.hidden) void load()
  else clearTimeout(timer)
}
onMounted(() => {
  document.addEventListener('visibilitychange', wake)
  void load()
})
onBeforeUnmount(() => {
  closed = true
  clearTimeout(timer)
  document.removeEventListener('visibilitychange', wake)
})
async function diagnose() {
  checking.value = true
  try {
    checks.value = await props.api('diagnose', {})
    void load()
  } catch (e: any) {
    error.value = e.message
  } finally {
    checking.value = false
  }
}
async function test(id: number) {
  checkingId.value = id
  try {
    const r = (await props.api('test-source', { id })) as ProbeResult
    tests.value[id] = r.ok
      ? [r.ms + ' ms', size(r.speed || 0) + '/s', r.height ? r.height + 'P' : '', r.codec]
          .filter(Boolean)
          .join(' · ')
      : r.error || '检测失败'
  } catch (e: any) {
    tests.value[id] = e.message
  } finally {
    checkingId.value = 0
  }
}
function save() {
  const s = data.value
  if (!s) return
  const { devices, events, cache, sources, sync, ...metrics } = s
  const report = {
    at: new Date(),
    ...metrics,
    checks: checks.value,
    deviceCount: devices.length,
    cache: { ...cache, warning: !!cache.warning },
    sources: sources.map(({ id, kind, updated, count, error }) => ({
      id,
      kind,
      updated,
      count,
      error: !!error,
    })),
    sync: Object.fromEntries(
      Object.entries(sync).map(([id, value]) => [id, { ...value, error: !!value.error }]),
    ),
    events: events.map(({ kind, at }) => ({ kind, at })),
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }))
  const a = document.createElement('a')
  a.download = 'TVHub-' + new Date().toISOString().slice(0, 10) + '.json'
  a.href = url
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}
function percent(n: number, d: number) {
  return d ? ((100 * n) / d).toFixed(1) + '%' : '—'
}
const rates = computed(() => {
  const items = data.value?.samples || []
  const values = items.map((s) => [s.live + s.vod, s.download, s.sync + s.check + s.poster, s.out])
  const peak = Math.max(1, ...values.flat())
  return ['播放拉流', '下载', '采集与检测', '发送至设备'].map((label, i) => ({
    label,
    speed: values.at(-1)?.[i] || 0,
    color: ['#33e3b2', '#80adff', '#ffbf72', '#bf93fc'][i],
    points: values
      .map(
        (row, k) =>
          (((90 - values.length + k) * 1000) / 89).toFixed(1) +
          ',' +
          (118 - (row[i] * 114) / peak).toFixed(1),
      )
      .join(' '),
  }))
})
const cards = computed(() => {
  const d = data.value
  if (!d) return []
  const c = d.cache
  return [
    ['播放设备', d.devices.length + ' 台', ['当前空闲', '播放优先', '缓冲保护'][d.pressure]],
    ['进程 CPU', d.cpuPercent + '%', d.cores + ' 个逻辑核心 · 1 核为 100%'],
    ['进程内存', size(d.ram), '系统可用 ' + size(d.freeRam)],
    ['数据盘可用', d.disk ? size(d.disk.free) : '未知', '总容量 ' + size(d.disk?.total || 0)],
    ['缓存命中', percent(c.hits, c.hits + c.misses), c.hits + ' 次命中 · ' + c.misses + ' 次未命中'],
    ['节省拉流', size(d.totals.cache + d.totals.merged), '合并请求 ' + size(d.totals.merged)],
    [
      '下载任务',
      d.downloads.jobs + ' 个进行中',
      d.downloads.queued + ' 个等待 · ' + d.downloads.failed + ' 个失败',
    ],
    ['事件循环 P95', d.lag + ' ms', '已运行 ' + duration(d.uptime)],
  ]
})
const moment = (n: number) =>
  n
    ? new Date(n).toLocaleString('zh-CN', {
        hour12: false,
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : '—'
const performanceRows = computed(() =>
  data.value
    ? ([
        ['直播', data.value.playback.tv],
        ['点播', data.value.playback.vod],
      ] as const)
    : [],
)
const label: Record<string, string> = { list: '直播', inline: '直播', epg: '节目单', vod: '点播' }
</script>
<template>
  <div class="monitor">
    <div class="row heading">
      <h2><Activity class="teal" :size="20" />运行状态</h2>
      <div class="controls">
        <button @click="load"><RefreshCw :size="15" />刷新</button>
        <button @click="diagnose" :disabled="checking">
          <Stethoscope :size="16" />{{ checking ? '检查中…' : '运行自检' }}
        </button>
        <button @click="save" :disabled="!data"><ArrowDownToLine :size="16" />导出诊断</button>
      </div>
    </div>
    <p class="alert" v-if="error">{{ error }}</p>
    <p v-if="!data && !error" class="empty">正在读取服务状态…</p>
    <div v-if="checks" class="panel checks">
      <div v-for="r in checks" :key="r.name">
        <span :class="r.ok ? 'teal' : 'warn'">{{ r.ok ? '通过' : '注意' }}</span>　{{ r.name }}
        <span class="sub">{{ r.detail }}</span>
      </div>
    </div>
    <template v-if="data">
      <div class="cards">
        <div class="panel" v-for="entry in cards" :key="entry[0]">
          <span>{{ entry[0] }}</span><b>{{ entry[1] }}</b
          ><small>{{ entry[2] }}</small>
        </div>
      </div>
      <div class="pair">
        <div class="panel traffic">
          <h3><Activity />服务流量 <small>最近 90 秒</small></h3>
          <div class="rates">
            <div v-for="v in rates" :key="v.label">
              <span :style="{ color: v.color }">{{ v.label }}</span><strong>{{ size(v.speed) }}/s</strong>
            </div>
          </div>
          <svg
            class="chart"
            viewBox="0 0 1000 120"
            preserveAspectRatio="none"
            role="img"
            aria-label="服务收发流量曲线"
          >
            <line v-for="i in 5" :key="i" x1="0" x2="1000" :y1="i * 24" :y2="i * 24" stroke="#28303b" />
            <polyline
              v-for="v in rates"
              :key="v.label"
              :points="v.points"
              fill="none"
              :stroke="v.color"
              vector-effect="non-scaling-stroke"
              stroke-width="1.8"
            />
          </svg>
          <small
            >本次启动以来　直播 {{ size(data.totals.live) }} · 点播 {{ size(data.totals.vod) }} · 下载
            {{ size(data.totals.download) }} · 发送 {{ size(data.totals.out) }}</small
          >
        </div>
        <div class="panel">
          <h3><HardDrive />缓存和下载</h3>
          <div class="kv">
            <span>已用视频缓存</span><b>{{ size(data.cache.bytes) }} / {{ data.cache.limitGB }} GB</b>
            <span>分片文件 / 已固定</span><b>{{ data.cache.files }} 个 / {{ data.cache.pinned }} 集</b>
            <span>缓存复用流量</span><b>{{ size(data.totals.cache) }}</b> <span>下载分片并发</span
            ><b>{{ data.downloads.active }} / {{ data.downloads.capacity }}</b> <span>等待下载连接</span
            ><b>{{ data.downloads.waiting }}</b> <span>当前总限速</span
            ><b>{{ data.downloads.rateKB ? size(data.downloads.rateKB * 1024) + '/s' : '不限速' }}</b>
          </div>
          <p class="warn" v-if="data.cache.warning">{{ data.cache.warning }}</p>
        </div>
      </div>
      <div class="panel">
        <h3><MonitorPlay />播放设备 <small>网页播放状态和近期客户端请求</small></h3>
        <p class="sub" v-if="!data.devices.length">暂无播放设备</p>
        <div class="scroll" v-else>
          <table>
            <thead>
              <tr>
                <th>设备</th>
                <th>内容</th>
                <th>当前线路</th>
                <th>状态</th>
                <th>画质</th>
                <th>缓冲</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(d, i) in data.devices" :key="i">
                <td>{{ d.device }} · {{ d.ip }}</td>
                <td>{{ d.mode }} · {{ d.name }}</td>
                <td>{{ d.line }}</td>
                <td :class="d.state === '缓冲中' ? 'warn' : 'teal'">{{ d.state }}</td>
                <td>{{ d.height ? d.height + 'P' : '—' }}</td>
                <td>{{ d.mode === '点播' ? d.buffer + ' 秒' : '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="performance">
          <span v-for="[name, v] in performanceRows" :key="name"
            ><b>{{ name }}</b
            >　启动成功率 {{ percent(v.plays, v.plays + v.failures) }} · 首帧
            {{ v.firstMs ? v.firstMs + ' ms' : '—' }} · {{ v.stalls }} 次缓冲 · {{ v.interruptions }} 次中断 ·
            {{ v.switches }} 次切换</span
          >
        </div>
      </div>
      <div class="pair">
        <div class="panel">
          <h3>
            <Radio />直播覆盖 <small>待检测 {{ data.tasks.pending }} 条</small>
          </h3>
          <div class="kv">
            <span>可用频道 / 总频道</span><b>{{ data.channels.available }} / {{ data.channels.total }}</b>
            <span>仅一条可用线路</span><b>{{ data.channels.single }} 个频道</b> <span>有当前节目单</span
            ><b>{{ data.channels.guide }} 个频道</b> <span>4K / HDR / HEVC</span
            ><b>{{ data.channels.ultra }} / {{ data.channels.hdr }} / {{ data.channels.hevc }} 条</b>
            <span>连续失败隔离中</span><b>{{ data.channels.isolated }} 条</b>
          </div>
          <div class="tags">
            <span v-for="[issue, n] in data.channels.problems" :key="issue">{{ issue }} {{ n }}</span>
          </div>
        </div>
        <div class="panel">
          <h3>
            <Database />点播片库 <small>{{ data.index.indexed ? '全文索引' : '普通检索' }}</small>
          </h3>
          <div class="kv">
            <span>已合并片目</span><b>{{ data.index.titles.toLocaleString() }}</b> <span>多源覆盖</span
            ><b
              >{{ data.index.multiple.toLocaleString() }} ·
              {{ percent(data.index.multiple, data.index.titles) }}</b
            >
            <span>索引待更新</span><b>{{ data.index.pending }} 条</b> <span>正在同步</span
            ><b>{{ data.tasks.updating.length }} 个来源</b>
          </div>
          <div class="tags">
            <span v-for="(n, key) in data.index.categories" :key="key">{{ key }} {{ n }}</span>
          </div>
        </div>
      </div>
      <div class="panel">
        <h3>启用中的来源 <small>同步数量为最近一次任务统计。播放数据来自网页播放器。</small></h3>
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th>来源</th>
                <th>内容 / 可用线路</th>
                <th>新增 / 更新 / 移除</th>
                <th>启动成功率</th>
                <th>首帧</th>
                <th>缓冲 / 中断 / 切换</th>
                <th>最近同步</th>
                <th>抽测一条线路</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in data.sources" :key="s.id">
                <td>
                  {{ s.title }}<small>{{ label[s.kind] }}</small>
                </td>
                <td>
                  {{ s.count
                  }}<small v-if="data.channels.sources[s.id]"
                    >可用 {{ data.channels.sources[s.id].ok }} /
                    {{ data.channels.sources[s.id].lines }}</small
                  >
                </td>
                <td>
                  <template v-if="data.sync[s.id]"
                    >{{ data.sync[s.id].added }} / {{ data.sync[s.id].changed }} / {{ data.sync[s.id].removed
                    }}<small>{{ (data.sync[s.id].elapsed / 1000).toFixed(1) }} 秒</small></template
                  ><template v-else>—</template>
                </td>
                <template v-if="data.playback.sources[s.id]">
                  <td>
                    {{
                      percent(
                        data.playback.sources[s.id].plays,
                        data.playback.sources[s.id].plays + data.playback.sources[s.id].failures,
                      )
                    }}
                  </td>
                  <td>{{ data.playback.sources[s.id].firstMs || '—' }} ms</td>
                  <td>
                    {{ data.playback.sources[s.id].stalls }} /
                    {{ data.playback.sources[s.id].interruptions }} /
                    {{ data.playback.sources[s.id].switches }}
                  </td>
                </template>
                <td colspan="3" v-else>暂无播放样本</td>
                <td>
                  {{ data.tasks.updating.includes(s.id) ? '同步中' : moment(s.updated)
                  }}<small class="warn" v-if="s.error">{{ s.error }}</small>
                </td>
                <td>
                  <button
                    class="teal"
                    v-if="s.kind !== 'epg' && s.count"
                    :disabled="!!checkingId"
                    @click="test(s.id)"
                  >
                    {{ checkingId === s.id ? '测速中…' : '测速' }}</button><small>{{ tests[s.id] }}</small>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="panel" v-if="Object.keys(data.quality).length">
        <h3>点播内容抽查 <small>每个来源最多抽查 100 条，按片目计数。缺集根据数字集号推测。</small></h3>
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th>来源</th>
                <th>抽查数</th>
                <th>有封面</th>
                <th>疑似缺集</th>
                <th>重复集号</th>
                <th>乱序</th>
                <th>预告等特殊内容</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(s, id) in data.quality" :key="id">
                <td>{{ data.sources.find((item) => item.id === Number(id))?.title }}</td>
                <td>{{ s.sample }}</td>
                <td>{{ s.poster }}</td>
                <td>{{ s.incomplete }}</td>
                <td>{{ s.duplicate }}</td>
                <td>{{ s.unsorted }}</td>
                <td>{{ s.extra }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="panel">
        <h3>近期事件 <small>导出时省略设备地址、来源地址和观看内容</small></h3>
        <p v-if="!data.events.length" class="sub">暂无事件</p>
        <div class="events">
          <p v-for="(event, i) in data.events" :key="i">
            <small>{{ moment(event.at) }}</small><b>{{ event.kind }}</b
            ><span>{{ event.message }}</span>
          </p>
        </div>
      </div>
    </template>
  </div>
</template>
<style scoped>
.monitor,
.cards,
.pair,
.checks {
  display: grid;
  gap: 16px;
  grid-template-columns: minmax(0, 1fr);
  font-variant-numeric: tabular-nums;
}
.pair,
.checks {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.cards {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}
.panel {
  padding: 20px;
  min-width: 0;
}
.cards b {
  font-size: 24px;
  display: block;
  margin: 5px 0;
}
.cards span,
.kv,
.events {
  color: #bbc5d2;
}
small {
  background: transparent;
  padding: 0;
  color: var(--muted);
  font-weight: 400;
  font-size: 12px;
}
h2,
h3,
.controls,
.rates,
.tags,
.performance,
.heading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
}
h2 {
  font-size: 20px;
}
h3 {
  font-size: 16px;
  margin: 0 0 16px;
  gap: 9px;
}
h3 svg {
  width: 18px;
  color: var(--accent);
}
.controls button {
  border: 1px solid #303744;
  border-radius: 8px;
  font-size: 13px;
  padding: 7px 11px;
}
.warn {
  color: #f9b18d;
}
.kv {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 13px;
  font-size: 13px;
}
.kv b {
  text-align: right;
  color: #f2f6fb;
  font-weight: 500;
}
.chart {
  height: 130px;
  width: 100%;
  display: block;
  margin: 8px 0 15px;
}
.rates {
  font-size: 12px;
  justify-content: space-between;
}
.rates strong {
  display: block;
  font-size: 14px;
  font-weight: 500;
}
.tags,
.performance {
  margin-top: 17px;
  font-size: 12px;
  gap: 8px;
  color: #b3bece;
}
.tags span {
  padding: 5px 10px;
  border-radius: 6px;
  background: #242b34;
}
.performance {
  justify-content: space-between;
}
.performance b {
  color: var(--accent);
}
.scroll,
.events {
  overflow: auto;
}
table {
  min-width: 100%;
  text-align: left;
  border-collapse: collapse;
}
th,
td {
  font-size: 13px;
  text-align: left;
  padding: 10px 15px 10px 0;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
th {
  font-weight: 500;
  color: #abb4c1;
  padding-top: 0;
}
td small {
  margin-top: 3px;
  display: block;
}
.events {
  max-height: 290px;
}
.events p {
  display: grid;
  grid-template-columns: 125px 48px 1fr;
  gap: 8px;
  margin: 0 0 8px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
@media (max-width: 850px) {
  .cards,
  .rates {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .pair,
  .checks {
    grid-template-columns: minmax(0, 1fr);
  }
  .panel {
    padding: 14px;
  }
  .cards,
  .monitor,
  .pair {
    gap: 10px;
  }
  .cards b {
    font-size: 19px;
  }
  .events p {
    grid-template-columns: 118px 1fr;
  }
  .events span {
    grid-column: 1/-1;
  }
  .controls {
    gap: 6px;
  }
  .controls button {
    padding: 5px 6px;
  }
}
</style>
