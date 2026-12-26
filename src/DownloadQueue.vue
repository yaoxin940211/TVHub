<script setup lang="ts">
import { ref, shallowRef, computed, onMounted, onBeforeUnmount } from 'vue'
import {
  ListVideo,
  ArrowLeft,
  ArrowUp,
  ArrowDown,
  RefreshCw,
  Settings2,
  Play,
  ExternalLink,
  FolderOpen,
  ChevronRight,
  ChevronLeft,
  X,
} from '@lucide/vue'
import { duration, size, sparkline, transfers } from './transfer-client'
import PlayerScreen from './PlayerScreen.vue'
import type { TransferSettings } from './bandwidth'

defineProps<{ page?: boolean }>()
const emit = defineEmits<{ localPlay: [] }>()
const states = {
  queued: '排队中',
  downloading: '下载中',
  merging: '合并校验中',
  waiting: '等待重试',
  paused: '已暂停',
  failed: '失败',
  done: '已完成',
}
type Job = {
  id: string
  title: string
  state: keyof typeof states
  film: string
  file: string
  done: number
  total: number
  bytes: number
  size?: number
  speed: number
  retryAt: number
  error: string
  limitKB: number
  verified?: { height: number; codec: string; audio: boolean; duration: number }
}
type Config = TransferSettings & { root: string; folder: string }
type Queue = {
  directory: string
  roots: string[]
  settings?: Config
  scheduled: boolean
  follows?: { name: string; film: string }[]
  jobs: Job[]
  stats?: {
    active: number
    waiting: number
    rateKB: number
    autoLimited?: boolean
    speed: number
    jobs: number
    capacity: number
  }
}
const data = shallowRef<Queue>(),
  busy = ref(false),
  error = ref(''),
  config = ref<Config>(),
  editing = ref(false)
const filters = ['全部', '进行中', '等待中', '已完成', '失败']
const filter = ref(0),
  text = ref(''),
  selected = ref<string[]>([]),
  current = ref(0),
  speeds = ref<number[]>([])
const jobs = computed(() => data.value?.jobs || [])
const groups = [
  Object.keys(states),
  ['downloading', 'merging'],
  ['queued', 'waiting', 'paused'],
  ['done'],
  ['failed'],
]
const results = computed(() =>
  jobs.value.filter((j) => j.title.toLowerCase().includes(text.value.trim().toLowerCase())),
)
const counts = computed(() => groups.map((g) => results.value.filter((j) => g.includes(j.state)).length))
const visible = computed(() => results.value.filter((j) => groups[filter.value].includes(j.state)))
const count = 40
const pages = computed(() => Math.max(1, Math.ceil(visible.value.length / count)))
const offset = computed(() => Math.min(current.value, pages.value - 1))
const rows = computed(() => visible.value.slice(offset.value * count, (offset.value + 1) * count))
const queued = computed(() => jobs.value.filter((j) => j.state === 'queued'))
const stats = computed(() => data.value?.stats)
const rateLabel = computed(() => {
  const s = stats.value
  if (!s?.rateKB) return '不限速'
  return (s.autoLimited ? '卡顿降速 ' : '限速 ') + size(s.rateKB * 1024) + '/s'
})
const speed = computed(() => stats.value?.speed ?? jobs.value.reduce((n, j) => n + j.speed, 0))
const checked = computed(
  () => rows.value.length > 0 && rows.value.every((j) => selected.value.includes(j.id)),
)
const followList = computed(() => data.value?.follows || [])
const video = ref<HTMLVideoElement>(),
  playbackError = ref(false),
  player = ref<HTMLDialogElement>(),
  watching = ref<Job>()
const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0') + ':00')
let timer = 0,
  controller: AbortController | undefined,
  stamp = 0
async function refresh(body?: object) {
  if (busy.value) return
  clearTimeout(timer)
  controller?.abort()
  controller = new AbortController()
  const signal = controller.signal
  busy.value = !!body
  if (body) error.value = ''
  try {
    const result = await transfers<Queue>(body, signal)
    if (signal.aborted) return
    data.value = result
    if (!body && error.value.startsWith('读取失败')) error.value = ''
    if (result.settings && !editing.value) config.value = { ...result.settings }
    if (Date.now() - stamp > 900) {
      speeds.value = [...speeds.value.slice(-59), speed.value]
      stamp = Date.now()
    }
    if (body) {
      selected.value = []
      if ('action' in body && body.action === 'settings') editing.value = false
    }
  } catch (e: any) {
    if (!signal.aborted) error.value = body ? e.message : '读取失败，' + e.message
  } finally {
    if (!signal.aborted) {
      busy.value = false
      if (!document.hidden)
        timer = window.setTimeout(
          () => refresh(),
          jobs.value.some((j) => ['downloading', 'merging', 'queued', 'waiting'].includes(j.state))
            ? 1500
            : 6500,
        )
    }
  }
}
function visibility() {
  if (!document.hidden) void refresh()
  else clearTimeout(timer)
}
onMounted(() => {
  void refresh()
  document.addEventListener('visibilitychange', visibility)
})
onBeforeUnmount(() => {
  controller?.abort()
  clearTimeout(timer)
  document.removeEventListener('visibilitychange', visibility)
})
function retry() {
  error.value = ''
  void refresh()
}
function editSettings() {
  editing.value = !editing.value
  if (data.value?.settings) config.value = { ...data.value.settings }
}
function switchPage(i: number) {
  current.value = i
  selected.value = []
}
function choose(i: number) {
  filter.value = i
  switchPage(0)
}
function operate(action: string, job?: Job) {
  const targets = job ? [job] : jobs.value.filter((j) => selected.value.includes(j.id))
  if (!targets.length) return
  if (
    action === 'remove' &&
    !confirm(
      '移除选中的 ' + targets.length + ' 条记录？未完成任务的临时分片将被清除，已保存的 MP4 文件会保留。',
    )
  )
    return
  let value: number | undefined
  if (action === 'limit') {
    const kb = prompt('任务限速（KB/s），填 0 取消单独限速', String(job?.limitKB || 0))
    if (kb === null) return
    value = Number(kb)
  }
  void refresh({ action, ...(job ? { id: job.id } : { ids: targets.map((j) => j.id) }), value })
}
function eta(j: Job) {
  if (!j.speed || j.state !== 'downloading') return ''
  const bytes = j.size || (j.done ? (j.bytes * j.total) / j.done : 0)
  return bytes > j.bytes ? ' · 约剩 ' + duration((bytes - j.bytes) / j.speed) : ''
}
function openPlayer(j: Job) {
  playbackError.value = false
  watching.value = j
  player.value?.showModal()
}
function retryPlayer() {
  playbackError.value = false
  video.value?.load()
}
</script>
<template>
  <section class="manager" :class="{ compact: !page }">
    <div v-if="page" class="manager-title row">
      <h2><ListVideo class="teal" :size="23" />下载管理</h2>
      <a href="/vod" class="sub"><ArrowLeft :size="16" />返回片库</a>
    </div>
    <p v-if="error" role="alert" class="alert">
      {{ error }}
      <button @click="retry()">重新读取</button>
    </p>
    <p v-if="!data && !error" class="empty">正在读取下载队列…</p>
    <template v-if="data">
      <p class="sub" v-if="!data.settings">重启 TVHub 服务后可使用本地播放、限速和批量管理。</p>
      <div class="overview">
        <div>
          <span class="sub">当前速度</span><strong>{{ size(speed) }}/s</strong>
        </div>
        <svg viewBox="0 0 200 42" aria-label="近期下载速度" role="img" preserveAspectRatio="none">
          <polyline
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            vector-effect="non-scaling-stroke"
            :points="sparkline(speeds)"
          />
        </svg>
        <div class="status">
          <b>{{ data.scheduled ? '等待下载时段' : (stats?.jobs || 0) + ' 个任务进行中' }}</b>
          <span v-if="stats" class="sub"
            >{{ rateLabel }} · 分片并发 {{ stats.active }} / {{ stats.capacity }}</span
          >
        </div>
        <div class="buttons">
          <button title="刷新队列" :disabled="busy" @click="refresh()"><RefreshCw :size="16" /></button>
          <button v-if="config" :aria-expanded="editing" @click="editSettings()">
            <Settings2 :size="16" />设置
          </button>
          <a v-if="!page" href="/vod?downloads=1" target="_blank" rel="noopener" title="独立窗口"
            ><ExternalLink :size="16"
          /></a>
        </div>
      </div>
      <form
        class="config"
        v-if="editing && config"
        @submit.prevent="refresh({ action: 'settings', value: config })"
      >
        <label
          >保存根目录<select v-model="config.root">
            <option v-for="root in data.roots" :key="root">{{ root }}</option>
          </select></label
        >
        <label
          >子目录<input v-model.trim="config.folder" maxlength="72" placeholder="可选，例如 家庭影院"
        /></label>
        <label
          >并行任务<select v-model.number="config.parallel">
            <option v-for="n in 4" :key="n" :value="n">{{ n }} 个</option>
          </select></label
        >
        <label
          >手动总限速（KB/s，0 不限速）<input
            type="number"
            required
            min="0"
            max="1048576"
            v-model.number="config.limitKB"
        /></label>
        <label class="inline"
          ><input type="checkbox" v-model="config.playbackFirst" />仅在播放卡顿时自动降速，流畅后解除</label
        >
        <label class="inline"><input type="checkbox" v-model="config.night" />仅在指定时段下载</label>
        <template v-if="config.night">
          <label
            >开始时间<select v-model.number="config.startHour">
              <option v-for="(h, i) in hours" :key="h" :value="i">{{ h }}</option>
            </select></label
          >
          <label
            >结束时间<select v-model.number="config.endHour">
              <option v-for="(h, i) in hours" :key="h" :value="i">{{ h }}</option>
            </select></label
          >
        </template>
        <p class="sub">目录变更仅对新任务生效。下载按影片或剧集分目录保存，时段以服务电脑的时钟为准。</p>
        <button :disabled="busy" class="primary">保存设置</button>
      </form>
      <div v-if="followList.length" class="follows">
        <button :disabled="busy" @click="refresh({ action: 'scan' })">检查更新</button>
        <span class="sub">自动追剧</span
        ><button
          v-for="f in followList"
          :key="f.film"
          title="停止追剧"
          :disabled="busy"
          @click="refresh({ action: 'unfollow', film: f.film })"
        >
          {{ f.name }} <X :size="13" />
        </button>
      </div>
      <div class="toolbar">
        <div class="filters">
          <button v-for="(f, i) in filters" :key="f" :aria-pressed="filter === i" @click="choose(i)">
            {{ f }} <small>{{ counts[i] }}</small>
          </button>
        </div>
        <input
          type="search"
          aria-label="搜索下载任务"
          v-model="text"
          @input="choose(filter)"
          placeholder="搜索片名或集数"
        />
      </div>
      <div class="bulk" v-if="rows.length && data.settings">
        <label
          ><input
            type="checkbox"
            :checked="checked"
            @change="selected = checked ? [] : rows.map((j) => j.id)"
          />本页全选</label
        >
        <span class="sub">已选 {{ selected.length }}</span>
        <template v-if="selected.length">
          <button :disabled="busy" @click="operate('pause')">暂停</button>
          <button :disabled="busy" @click="operate('resume')">继续 / 重试</button>
          <button :disabled="busy" @click="operate('limit')">限速</button>
          <button :disabled="busy" @click="operate('remove')">移除</button>
        </template>
      </div>
      <div class="queue">
        <p v-if="!rows.length" class="empty">
          {{ jobs.length ? '没有符合条件的任务' : '暂无任务，在播放页点击「下载视频」添加。' }}
        </p>
        <div class="job" v-for="j in rows" :key="j.id">
          <input
            v-if="data.settings"
            type="checkbox"
            v-model="selected"
            :value="j.id"
            :aria-label="'选择 ' + j.title"
          />
          <div class="details">
            <div class="row">
              <strong>{{ j.title }}</strong><span :class="'state ' + j.state">{{ states[j.state] }}</span>
            </div>
            <progress v-if="j.state !== 'done'" :max="j.total || 1" :value="j.total ? j.done : undefined" />
            <div class="info">
              <span
                >{{ size(j.bytes) }}{{ j.size && j.size > j.bytes ? ' / ' + size(j.size) : '' }}
                <template v-if="j.total && j.state !== 'done'">
                  · {{ j.done }}/{{ j.total }} · {{ Math.floor((j.done / j.total) * 100) }}%</template
                >
                <template v-if="j.speed"> · {{ size(j.speed) }}/s{{ eta(j) }}</template>
                <template v-if="j.limitKB && j.state !== 'done'">
                  · 限速 {{ size(j.limitKB * 1024) }}/s</template
                >
                <template v-if="j.state === 'waiting'">
                  · {{ new Date(j.retryAt).toLocaleTimeString('zh-CN', { hour12: false }) }} 后重试</template
                >
                <template v-if="j.verified">
                  · {{ j.verified.height }}p · {{ j.verified.codec }} · {{ duration(j.verified.duration) }} ·
                  {{ j.verified.audio ? '含音轨' : '无音轨' }}</template
                >
              </span>
              <div class="buttons">
                <template v-if="j.state === 'queued' && data.settings">
                  <button v-if="queued[0] !== j" @click="operate('top', j)">置顶</button>
                  <button :disabled="busy || queued[0] === j" aria-label="上移" @click="operate('up', j)">
                    <ArrowUp :size="13" />
                  </button>
                  <button
                    :disabled="busy || queued[queued.length - 1] === j"
                    aria-label="下移"
                    @click="operate('down', j)"
                  >
                    <ArrowDown :size="13" />
                  </button>
                </template>
                <template v-if="j.state === 'done'">
                  <button class="teal" v-if="data.settings" @click="openPlayer(j)">
                    <Play :size="14" />本地播放
                  </button>
                  <a :href="'/api/downloads/' + j.id + '/file'" :download="j.file.split(/[\\/]/).pop()"
                    >另存为</a
                  >
                </template>
                <template v-else-if="j.state !== 'merging'">
                  <button v-if="data.settings" :disabled="busy" @click="operate('limit', j)">限速</button>
                  <button
                    v-if="['downloading', 'queued', 'waiting'].includes(j.state)"
                    :disabled="busy"
                    @click="operate('pause', j)"
                  >
                    暂停
                  </button>
                  <button
                    v-if="['failed', 'paused', 'waiting'].includes(j.state)"
                    :disabled="busy"
                    @click="operate('resume', j)"
                  >
                    {{ j.state === 'paused' ? '继续' : '重试' }}
                  </button>
                  <button
                    v-if="data.settings && ['failed', 'waiting', 'paused'].includes(j.state)"
                    :disabled="busy"
                    @click="operate('alternate', j)"
                  >
                    换源重试
                  </button>
                </template>
                <button
                  v-if="j.state !== 'merging' && (data.settings || j.state !== 'downloading')"
                  :disabled="busy"
                  @click="operate('remove', j)"
                >
                  {{ j.state === 'done' ? '移除记录' : '移除' }}
                </button>
              </div>
            </div>
            <p v-if="j.error" class="problem">{{ j.error }}</p>
            <p v-if="page && j.state === 'done'" class="sub">{{ j.file }}</p>
          </div>
        </div>
      </div>
      <div v-if="pages > 1" class="buttons pages">
        <button :disabled="offset <= 0" @click="switchPage(offset - 1)">
          <ChevronLeft :size="16" />上一页</button
        >{{ offset + 1 }} / {{ pages }}
        <button :disabled="offset >= pages - 1" @click="switchPage(offset + 1)">
          下一页<ChevronRight :size="16" />
        </button>
      </div>
      <div class="directory sub">
        <FolderOpen :size="16" /><span
          >保存位置　{{ data.directory }}<br />关闭网页后将继续下载，请保持 TVHub 服务运行。</span
        >
      </div>
      <dialog ref="player" aria-label="本地播放" @close="watching = undefined">
        <div class="row">
          <strong>{{ watching?.title }}</strong><button @click="player?.close()" aria-label="关闭本地播放">
            <X />
          </button>
        </div>
        <PlayerScreen v-if="watching" :video="video" :title="watching.title" :busy="playbackError">
          <video
            ref="video"
            :src="'/api/downloads/' + watching.id + '/play'"
            autoplay
            playsinline
            @playing="emit('localPlay')"
            @error="playbackError = true"
          ></video>
          <div v-if="playbackError" class="connecting" role="alert">
            无法播放本地视频，请检查文件或使用其他播放器打开。
            <button @click="retryPlayer"><RefreshCw :size="16" />重试</button>
          </div>
        </PlayerScreen>
      </dialog>
    </template>
  </section>
</template>
<style scoped>
.manager {
  max-width: 1080px;
  margin: 26px auto 48px;
  accent-color: var(--accent);
}
.compact {
  margin: 16px auto 0;
}
.manager-title {
  margin-bottom: 24px;
}
h2 {
  font-size: 22px;
}
.overview,
.toolbar,
.bulk,
.filters,
.info,
.buttons,
.follows,
.directory {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 14px;
}
.overview,
.config,
dialog {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 20px;
  gap: 22px;
}
.overview > div:not(.buttons) {
  display: grid;
  gap: 3px;
}
.overview strong {
  font-size: 22px;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}
.overview > svg {
  flex: 1;
  height: 44px;
  color: var(--accent);
  min-width: 65px;
  background: repeating-linear-gradient(0deg, transparent, transparent 13px, #313b47 14px);
}
.overview .status b,
.overview .status span {
  white-space: nowrap;
}
.overview .buttons {
  margin-left: auto;
}
.compact .overview {
  padding: 13px;
  gap: 14px;
  background: var(--bg);
}
.config {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  margin-top: 12px;
  gap: 15px;
}
.config label {
  display: grid;
  gap: 6px;
  align-items: center;
}
.config .inline,
.bulk label {
  display: flex;
  align-items: center;
  gap: 6px;
}
.config p {
  grid-column: 1/-1;
}
.config button {
  justify-self: start;
}
input[type='checkbox'] {
  cursor: pointer;
  margin: 0;
  width: 15px;
  height: 15px;
}
.follows,
.toolbar {
  margin: 22px 0 16px;
  justify-content: space-between;
}
.follows {
  justify-content: flex-start;
}
.buttons,
.filters {
  gap: 7px;
}
.buttons > *,
.filters button,
.follows button,
.bulk button {
  font-size: 13px;
  padding: 6px 9px;
  border-radius: 7px;
  background: #242b34;
}
.filters button {
  color: #b8c1cd;
  padding: 8px 12px;
}
.filters button[aria-pressed='true'] {
  color: var(--accent);
  background: var(--soft);
}
.toolbar input {
  font-size: 13px;
  padding: 8px 12px;
}
.bulk {
  font-size: 13px;
  min-height: 36px;
  gap: 9px;
  margin-bottom: 6px;
}
.compact .queue {
  max-height: 42dvh;
  overflow: auto;
  padding-right: 5px;
}
.job {
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel);
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 16px;
  margin-bottom: 10px;
}
.compact .job {
  background: #10151c;
  padding: 12px;
}
.job strong {
  min-width: 0;
  white-space: normal;
}
.filters {
  padding: 0;
  border: 0;
}
.job input[type='checkbox'] {
  margin-top: 3px;
  flex-shrink: 0;
}
.details {
  flex: 1;
  overflow-wrap: anywhere;
  min-width: 0;
}
.state {
  font-size: 12px;
  color: #a7b3c2;
  white-space: nowrap;
}
.done,
.downloading {
  color: var(--accent);
}
.problem,
.failed,
.waiting {
  color: #ffb391;
  font-size: 13px;
}
progress {
  display: block;
  width: 100%;
  height: 7px;
  margin: 10px 0;
}
.info {
  justify-content: space-between;
  font-size: 13px;
  color: #b8c1cd;
  margin: 8px 0;
  gap: 8px;
}
.info .buttons > * {
  background: transparent;
  padding: 3px 4px;
  color: var(--accent);
}
.info .buttons button:last-child {
  color: var(--muted);
}
.directory {
  border-top: 1px solid var(--border);
  margin-top: 10px;
  padding-top: 15px;
  overflow-wrap: anywhere;
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 9px;
  align-items: start;
  line-height: 1.7;
}
.pages {
  justify-content: center;
}
dialog {
  width: min(960px, 93vw);
  color: white;
}
dialog::backdrop {
  background: #040608dc;
}
dialog .screen:not(.expanded) {
  margin-top: 12px;
  max-height: 75vh;
  max-height: 75dvh;
}
dialog strong {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
@media (max-width: 620px) {
  dialog {
    padding: 10px;
    width: 98vw;
    max-width: 98vw;
  }
  .manager {
    margin-top: 14px;
  }
  .overview,
  .compact .overview {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    padding: 14px;
    gap: 13px 7px;
  }
  .overview > svg {
    grid-column: 1/-1;
    grid-row: 2;
    width: 100%;
    min-width: 0;
    height: 30px;
  }
  .overview .buttons {
    grid-column: 2;
    grid-row: 1;
    gap: 4px;
  }
  .overview .buttons > * {
    padding: 6px;
  }
  .overview .status {
    grid-column: 1/-1;
    display: flex !important;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
    font-size: 13px;
  }
  .overview strong {
    font-size: 18px;
  }
  .job {
    padding: 12px;
    gap: 9px;
  }
  .manager .sub {
    font-size: 12px;
  }
  .filters {
    gap: 5px;
    width: 100%;
  }
  .filters button {
    font-size: 12px;
    padding: 7px 6px;
    gap: 4px;
    flex: 1;
    white-space: nowrap;
  }
  .filters small {
    display: none;
  }
  .toolbar input {
    width: 100%;
  }
  .config {
    padding: 12px;
    grid-template-columns: 1fr;
  }
}
</style>
