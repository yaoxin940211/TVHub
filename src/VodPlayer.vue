<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref } from 'vue'
import Hls from 'hls.js'
import { local } from './transfer-client'
import { bufferVod, defaultBuffer, type BufferSettings } from './vod-buffer'
import {
  bufferLeft,
  playbackMode,
  modeNames,
  rememberMode,
  routePicker,
  playbackReport,
  playbackCall,
  probeLabel,
} from './playback-client'
import { choices, variant, defaultEpisode, type Choice } from './vod-selection'
import { versionTags, compatible } from './quality'
import { prepareNext, nextPlan, type NextPlan } from './next-video'
import { read } from './vod-client'
import { Settings2, Pin, Lock, Unlock } from '@lucide/vue'
import { ArrowLeft, Heart, SkipForward, RotateCcw, Layers, LayoutGrid, LoaderCircle } from '@lucide/vue'
import { type Detail, type Part, type Source, request, historyList, save, position } from './vod-client'
import { saveRemote, viewer, syncWarning } from './vod-client'
import Downloads from './Downloads.vue'
import PlayerScreen from './PlayerScreen.vue'
const props = defineProps<{ id: string; back: string; liked: boolean }>()
const screen = ref<InstanceType<typeof PlayerScreen>>()
defineEmits<{ like: [] }>()
const film = ref<Detail>(),
  line = ref<Source>(),
  part = ref<Part>(),
  video = ref<HTMLVideoElement>()
const message = ref(''),
  error = ref(''),
  notice = ref(''),
  resolution = ref(0),
  speed = ref(1)
const nextPart = computed(
  () => line.value?.episodes[(line.value?.episodes.findIndex((e) => e.key === part.value?.key) ?? -1) + 1],
)
const attempted = new Set<string>()
let hls: Hls | undefined,
  seq = 0,
  watchdog = 0,
  canSave = false,
  lastSaved = 0
let pendingTime = 0
let tune: ReturnType<typeof bufferVod> | undefined
const mode = playbackMode()
const buffering = ref(read<BufferSettings>('buffer', defaultBuffer))
const locked = ref(read<string>('lock.' + props.id, ''))
const picker = routePicker()
const { tests, measuring } = picker
const options = ref<HTMLDialogElement>()
const cacheInfo = ref({ cached: 0, pinned: false })
const cacheMessage = ref('')
let report: ReturnType<typeof playbackReport> | undefined
let stallTimer = 0,
  waitingSince = 0,
  stalls: number[] = [],
  expectedDuration = 0,
  lastCheck = 0
let standby: Choice | undefined
let nextLoad: AbortController | undefined
let nextRoute: Choice | undefined
let nextPhase = 0
let preparedPlan: NextPlan | undefined
let cacheTimer = 0

const prepared = ref('')
const available = computed(() =>
  film.value && line.value && part.value
    ? choices(film.value.routes, line.value, part.value, tests.value, { all: true })
    : [],
)
function lineDetails(r: Source) {
  const ep = r.episodes.find((e) => e.key === part.value?.key)
  if (!ep) return '无本集'
  const version = variant(r, ep)
  const result = tests.value[ep.path]
  const detail = ep.local
    ? '已下载'
    : probeLabel(result) || (r.health?.firstMs ? '首帧 ' + r.health.firstMs + ' ms' : '')
  return [versionTags({ ...version, resolution: result?.height ? undefined : version.resolution }), detail]
    .filter(Boolean)
    .join(' · ')
}
const info = computed(() => (line.value && part.value ? versionTags(variant(line.value, part.value)) : ''))
function lockSource() {
  cancelNext()
  locked.value = locked.value ? '' : line.value?.id || ''
  save('lock.' + props.id, locked.value)
}
function applyBuffer() {
  buffering.value.seconds = Math.min(240, Math.max(15, Number(buffering.value.seconds) || 90))
  save('buffer', buffering.value)
  tune?.(speed.value, buffering.value)
}
async function checkCache(pin?: boolean) {
  const episode = part.value
  if (!episode || episode.local || !line.value?.provider) return
  try {
    const reply = await playbackCall('cache', { path: episode.path, pin })
    const data = await reply.json()
    if (!reply.ok) throw Error(data.error || '无法读取缓存')
    if (part.value !== episode) return
    cacheInfo.value = data
    episode.cached = data.cached
    episode.pinned = data.pinned
    cacheMessage.value = ''
  } catch (e: any) {
    if (pin !== undefined) cacheMessage.value = e.message
  }
}
function optionsFor(source: Source, episode: Part, skip?: Set<string>, duration?: number) {
  return choices(film.value?.routes || [], source, episode, tests.value, { skip, duration, last: source.id })
}
async function select(source: Source, episode: Part, skip?: Set<string>, duration?: number, timeout = 950) {
  const list = optionsFor(source, episode, skip, duration)
  const fixed = list.find((c) => c.source.id === locked.value)
  if (fixed) return fixed
  const path = await picker.pick(list, mode.value, timeout, !!skip)
  const valid = optionsFor(source, episode, skip, duration)
  return (
    valid.find((c) => c.path === path) ||
    valid.find((c) => !tests.value[c.path] || tests.value[c.path].ok) ||
    valid[0]
  )
}
async function autoPick() {
  if (!line.value || !part.value) return
  locked.value = ''
  save('lock.' + props.id, '')
  rememberMode(mode.value)
  cancelNext()
  const key = seq
  const choice = await select(line.value, part.value, undefined, video.value?.duration)
  if (choice && seq === key && (choice.source.id !== line.value.id || error.value))
    await start(choice.source, choice.episode, video.value?.currentTime || pendingTime)
}
function resetWait() {
  window.clearTimeout(stallTimer)
  waitingSince = 0
  standby = undefined
}
function cancelNext() {
  nextLoad?.abort()
  nextLoad = undefined
  nextPhase = 0
  nextRoute = undefined
  preparedPlan = undefined
  prepared.value = ''
}
async function preloadNext(v: HTMLVideoElement) {
  const next = nextPart.value,
    current = line.value
  if (
    !current ||
    !next ||
    !v.duration ||
    v.paused ||
    v.seeking ||
    waitingSince ||
    document.hidden ||
    nextPhase >= 5
  )
    return
  const left = v.duration - v.currentTime
  if (left > 180 || left < 1 || bufferLeft(v) < Math.min(14 * speed.value, left - 0.5)) return
  if (nextPhase === 0) {
    nextPhase = 1
    const key = seq
    const result = await select(current, next, undefined, undefined, 1200)
    if (key !== seq || nextPhase !== 1) return
    nextRoute = result
    nextPhase = 2
    if (!result) {
      nextPhase = 5
      return
    }
    if (result.episode.local) {
      nextPhase = 5
      prepared.value = '下一集已下载'
      return
    }
    prepared.value = '下一集线路已就绪'
  }
  if (left <= 60 && nextPhase === 2 && nextRoute) {
    nextPhase = 3
    const task = (nextLoad = new AbortController())
    const plan = await nextPlan(nextRoute.path, task.signal).catch(() => undefined)
    if (task.signal.aborted) return
    preparedPlan = plan
    nextPhase = plan ? 4 : 5
    if (plan) prepared.value = '下一集播放地址已就绪'
  }
  if (left <= 30 && nextPhase === 4 && preparedPlan && nextLoad) {
    nextPhase = 5
    const task = nextLoad
    try {
      await prepareNext(preparedPlan, task.signal)
      if (!task.signal.aborted) prepared.value = '下一集已预加载'
    } catch {
      if (!task.signal.aborted) prepared.value = ''
    }
  }
}
function chooseEpisode(key: string) {
  const episode = line.value?.episodes.find((e) => e.key === key)
  if (episode && line.value) {
    screen.value?.focus()
    void start(line.value, episode)
  }
}
function chooseNext() {
  screen.value?.focus()
  playNext()
}
function playNext() {
  if (!line.value || !nextPart.value) return
  const chosen = nextRoute
  if (chosen && (!locked.value || locked.value === chosen.source.id))
    void start(chosen.source, chosen.episode)
  else void start(line.value, nextPart.value)
}

function remember(finished = false) {
  const v = video.value
  if (
    !line.value ||
    !part.value ||
    !v ||
    !canSave ||
    !Number.isFinite(v.duration) ||
    v.duration <= 0 ||
    v.seeking
  )
    return
  const list = historyList()
  // Closing a paused tab must not overwrite newer progress from another device.
  const previous = list[props.id]
  if (
    viewer.value &&
    v.paused &&
    !finished &&
    !syncWarning.value &&
    previous?.route === line.value.id &&
    previous.label === part.value.label &&
    previous.time === v.currentTime
  )
    return
  list[props.id] = {
    route: line.value.id,
    episode: viewer.value && film.value?.category === '电影' ? 'main' : part.value.key,
    label: part.value.label,
    time: finished ? 0 : v.currentTime,
    duration: v.duration,
    at: Date.now(),
  }
  if (viewer.value) saveRemote(props.id, list[props.id], finished)
  else
    save(
      'history',
      Object.fromEntries(
        Object.entries(list)
          .sort((a, b) => b[1].at - a[1].at)
          .slice(0, 100),
      ),
    )
  lastSaved = Date.now()
}
function flush() {
  remember()
}
function release() {
  seq++
  resetWait()
  picker.cancel()
  report?.stop()
  report = undefined
  cancelNext()
  clearInterval(cacheTimer)
  clearTimeout(watchdog)
  canSave = false
  tune = undefined
  hls?.destroy()
  hls = undefined
}
async function start(
  source: Source,
  episode: Part,
  offset = 0,
  fallback = false,
  startedAt = performance.now(),
) {
  remember()
  const volume = video.value?.volume ?? 1
  const muted = video.value?.muted ?? false
  release()
  if (!fallback) {
    attempted.clear()
    expectedDuration = 0
  }
  stalls = []
  cacheInfo.value = { cached: episode.local ? 1 : episode.cached || 0, pinned: !!episode.pinned }
  cacheMessage.value = ''
  attempted.add(source.id)
  line.value = source
  part.value = episode
  pendingTime = offset
  void checkCache()
  cacheTimer = window.setInterval(() => void checkCache(), 12000)
  error.value = ''
  message.value = fallback ? '正在切换至' + source.name : '正在加载视频'
  notice.value = offset > 1 ? '已续播至 ' + position(offset) : ''
  resolution.value = 0
  const token = seq
  await nextTick()
  const v = video.value
  if (!v || token !== seq) return
  if (v.volume !== volume) v.volume = volume
  v.muted = muted
  v.defaultPlaybackRate = speed.value
  v.onratechange = () => {
    if (token !== seq || !v.readyState) return
    speed.value = v.playbackRate
    tune?.(speed.value)
  }
  const current = () => token === seq
  if (!episode.local) report = playbackReport(v, episode.path, startedAt)
  const alternates = () => (locked.value ? [] : optionsFor(source, episode, attempted, expectedDuration))
  let failing = false
  const fail = async () => {
    if (!current() || failing) return
    failing = true
    clearTimeout(watchdog)
    clearTimeout(stallTimer)
    const at = canSave ? v.currentTime : pendingTime
    pendingTime = at
    if (episode.local) {
      report?.stop()
      episode.local = undefined
      await start(source, episode, at, true)
      return
    }
    const backup = standby
    const list = alternates()
    report?.fail(!!list.length)
    if (list.length) {
      message.value = '正在检查备用线路'
      const other = backup || (await select(source, episode, attempted, expectedDuration, 700))
      if (!current()) return
      if (other) {
        await start(other.source, other.episode, at, true)
        return
      }
    }
    remember()
    release()
    message.value = ''
    error.value = locked.value
      ? '锁定的线路无法播放，请取消锁定或选择其他来源。'
      : '本集可匹配的线路均未能播放，请重试或选择其他集。'
  }
  const timeout = (ms = alternates().length ? 7800 : 18000) => {
    clearTimeout(watchdog)
    watchdog = window.setTimeout(fail, ms)
  }
  timeout()
  v.onerror = () => void fail()
  v.onloadedmetadata = () => {
    if (!current() || failing) return
    if (fallback && expectedDuration && !compatible(undefined, undefined, expectedDuration, v.duration)) {
      void fail()
      return
    }
    if (Number.isFinite(v.duration)) expectedDuration = v.duration
    v.playbackRate = speed.value
    if (offset > 1 && offset < v.duration - 1) v.currentTime = offset
  }
  v.onplaying = () => {
    if (!current() || failing) return
    resetWait()
    clearTimeout(watchdog)
    message.value = ''
    resolution.value = v.videoHeight
    canSave = true
    remember()
  }
  v.onpause = () => {
    if (current() && canSave) {
      clearTimeout(watchdog)
      resetWait()
      remember()
    }
  }
  v.onwaiting = () => {
    if (!current() || v.paused || waitingSince || failing || !canSave) return
    if (v.seeking) {
      timeout()
      return
    }
    waitingSince = Date.now()
    const at = waitingSince
    if (nextPhase) cancelNext()
    timeout()
    stallTimer = window.setTimeout(async () => {
      if (!current() || waitingSince !== at || v.paused || v.seeking) return
      tune?.(speed.value, buffering.value, true)
      stalls = stalls.filter((n) => at - n < 60000)
      stalls.push(at)
      if (!alternates().length) return
      const other = await select(source, episode, attempted, expectedDuration, 1800)
      if (!current() || waitingSince !== at || !other || failing || v.paused) return
      if (other.episode.local || tests.value[other.path]?.ok) {
        standby = other
        timeout(Math.max(300, (stalls.length >= 3 ? 2500 : 5000) - (Date.now() - at)))
      }
    }, 1400)
  }
  v.onseeking = () => {
    resetWait()
    if (nextPhase) cancelNext()
    if (!v.paused) timeout()
  }
  v.onseeked = () => {
    if (current()) {
      if (v.readyState >= 3 || v.paused) clearTimeout(watchdog)
      remember()
    }
  }
  v.ontimeupdate = () => {
    if (!current() || failing) return
    const now = Date.now()
    if (now - lastSaved >= 3000) remember()
    if (canSave && now - lastCheck >= 1000) {
      lastCheck = now
      void preloadNext(v)
    }
  }
  v.onended = () => {
    if (!current()) return
    remember(true)
    canSave = false
    if (nextPart.value) playNext()
  }
  const play = async () => {
    if (!current()) return
    try {
      await v.play()
    } catch (e: any) {
      if (!current() || e.name === 'AbortError') return
      if (e.name !== 'NotAllowedError') {
        fail()
        return
      }
      v.muted = true
      try {
        await v.play()
      } catch {
        if (current()) {
          clearTimeout(watchdog)
          message.value = ''
        }
      }
    }
  }
  const mediaPath = episode.local || episode.path
  if (mediaPath.endsWith('.m3u8') && Hls.isSupported()) {
    const engine = (hls = new Hls({
      startPosition: offset > 1 ? offset : -1,
      progressive: true,
      startFragPrefetch: true,
      maxBufferLength: 45,
      maxMaxBufferLength: 75,
      backBufferLength: 30,
    }))
    tune = bufferVod(engine, location.origin, buffering.value)
    tune(speed.value)
    engine.on(Hls.Events.ERROR, (_, e) => {
      if (e.fatal) fail()
    })
    engine.on(Hls.Events.MANIFEST_PARSED, () => void play())
    engine.loadSource(mediaPath)
    engine.attachMedia(v)
  } else {
    v.src = mediaPath
    void play()
  }
}
function switchLine(source: Source) {
  const same = source.episodes.find((e) => e.key === part.value?.key)
  if (!same && !confirm('该来源没有对应集，是否从此来源第一集开始？')) return
  if (
    same &&
    line.value &&
    part.value &&
    !compatible(variant(line.value, part.value), variant(source, same)) &&
    !confirm('此线路可能是不同语言或剪辑版本，仍要切换吗？')
  )
    return
  if (locked.value) {
    locked.value = source.id
    save('lock.' + props.id, source.id)
  }
  void start(source, same || defaultEpisode(source), same ? video.value?.currentTime || pendingTime : 0)
}
function restart() {
  if (video.value) {
    video.value.currentTime = 0
    pendingTime = 0
    notice.value = ''
    void video.value.play()
  }
}
onMounted(async () => {
  window.addEventListener('pagehide', flush)
  try {
    const token = seq
    const startedAt = performance.now()
    const data = (film.value = await request<Detail>('/api/vod/' + props.id))
    if (seq !== token) return
    document.title = data.name + ' · TVHub'
    const saved = historyList()[props.id]
    const source =
      data.routes.find(
        (r) =>
          r.id === saved?.route &&
          (data.category === '电影' || r.episodes.some((p) => p.key === saved.episode)),
      ) ||
      data.routes.find((r) => r.episodes.some((p) => p.key === saved?.episode)) ||
      data.routes.find((r) => !variant(r, defaultEpisode(r)).kind) ||
      data.routes[0]
    const found =
      source.episodes.find((p) => p.key === saved?.episode) ||
      (saved?.episode === 'main' && data.category === '电影'
        ? source.episodes.find((e) => e.label === saved.label) || source.episodes[0]
        : undefined)
    const initial = found || defaultEpisode(source)
    const wanted = data.routes.find(
      (r) => r.id === locked.value && r.episodes.some((e) => e.key === initial.key),
    )
    if (!wanted && locked.value) {
      locked.value = ''
      save('lock.' + props.id, '')
    }
    const forced = wanted?.episodes.find((e) => e.key === initial.key)
    const choice =
      wanted && forced
        ? { source: wanted, episode: forced }
        : await select(source, initial, undefined, found ? saved.duration : 0)
    if (seq !== token) return
    await start(
      choice?.source || source,
      choice?.episode || initial,
      found ? saved.time : 0,
      false,
      startedAt,
    )
  } catch (e: any) {
    error.value = e.message
  }
})
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', flush)
  remember()
  release()
})
</script>
<template>
  <main class="cinema">
    <div class="row top">
      <a :href="back"><ArrowLeft :size="17" />返回片库</a>
      <div v-if="film" class="row">
        <Downloads v-if="line && part" :line="line" :part="part" :film="film" @local-play="video?.pause()" />
        <button @click="$emit('like')" :class="{ teal: liked }">
          <Heart :size="18" :fill="liked ? 'currentColor' : 'none'" />{{ liked ? '已收藏' : '收藏影片' }}
        </button>
      </div>
    </div>
    <p v-if="syncWarning" class="alert">{{ syncWarning }}</p>
    <p v-if="!film || !line" class="empty">{{ error || (film ? '正在选择播放线路…' : '正在读取片目…') }}</p>
    <template v-else-if="line && part">
      <div class="theater">
        <section class="left">
          <PlayerScreen
            ref="screen"
            :video="video"
            :path="part.local || part.path"
            :title="film.name + ' · ' + part.label"
            :busy="!!(message || error)"
            :can-next="!!nextPart"
            :items="line.episodes.length > 1 ? line.episodes : undefined"
            :selected="part.key"
            @choose="chooseEpisode"
            @step="playNext"
          >
            <video :key="line.id + part.path + seq" ref="video" playsinline preload="auto"></video>
            <div v-if="message || error" class="connecting" role="status">
              <LoaderCircle v-if="message" class="spin" />{{ error || message }}
              <button v-if="error" @click="start(line, part, pendingTime)">
                <RotateCcw :size="16" />重试
              </button>
            </div>
          </PlayerScreen>
          <div class="row info">
            <h1>
              {{ film.name }} <span>{{ part.label }}</span>
            </h1>
            <button v-if="nextPart" @click="chooseNext"><SkipForward :size="18" />下一集</button>
          </div>
          <div class="row under">
            <div>
              <span v-if="resolution">{{ resolution }}P</span>
              {{ [film.year, film.area, film.category, info].filter(Boolean).join(' · ') }}
            </div>
            <button @click="options?.showModal()"><Settings2 :size="16" />播放设置</button>
          </div>
          <div v-if="line.provider" class="row cache-note">
            <span v-if="part.local">正在播放本地文件</span>
            <span v-else>本集缓存 {{ Math.floor(cacheInfo.cached * 100) }}%</span>
            <button
              v-if="local && !part.local"
              @click="checkCache(!cacheInfo.pinned)"
              :class="{ teal: cacheInfo.pinned }"
            >
              <Pin :size="14" />{{ cacheInfo.pinned ? '取消固定' : '固定缓存' }}
            </button>
            <span class="teal">{{ prepared }}</span>
            <span class="alert" v-if="cacheMessage">{{ cacheMessage }}</span>
          </div>
          <button class="resume" v-if="notice && !error" @click="restart">
            <RotateCcw :size="15" />{{ notice }} · 从头播放
          </button>
        </section>
        <section class="selection panel">
          <div class="row">
            <h2>
              <Layers :size="18" />播放源 <small>{{ film.routes.length }}</small>
            </h2>
            <button
              v-if="line.provider"
              class="measure"
              :disabled="measuring"
              @click="picker.testAll(available)"
            >
              {{ measuring ? '测速中…' : '线路测速' }}
            </button>
          </div>
          <div class="smart-source row">
            <select aria-label="点播选源偏好" v-model="mode" @change="autoPick">
              <option v-for="(name, id) in modeNames" :key="id" :value="id">{{ name }}</option>
            </select>
            <button
              @click="lockSource"
              :aria-pressed="!!locked"
              :class="{ chosen: locked }"
              :title="locked ? '取消锁定，允许自动换源' : '锁定当前来源，关闭自动换源'"
            >
              <component :is="locked ? Lock : Unlock" :size="14" />{{ locked ? '已锁定' : '锁定' }}
            </button>
          </div>
          <div class="providers">
            <button
              v-for="r in film.routes"
              :key="r.id"
              @click="switchLine(r)"
              :class="{ chosen: r.id === line.id }"
            >
              <strong>{{ r.name }}</strong>
              <span v-if="lineDetails(r)">{{ lineDetails(r) }}</span>
            </button>
          </div>
          <h2>
            <LayoutGrid :size="18" />选集 <small>{{ line.episodes.length }}</small>
          </h2>
          <div v-if="line.issues" class="issues">
            <span v-if="line.issues.missing.length">可能缺集 {{ line.issues.missing.join('、') }}</span>
            <span v-if="line.issues.duplicates">重复集号 {{ line.issues.duplicates }} 个</span>
            <span v-if="line.issues.unsorted">已按集号排序</span>
          </div>
          <div class="episodes">
            <button
              v-for="e in line.episodes"
              :key="e.key"
              :class="{ chosen: e.key === part.key }"
              :aria-current="e.key === part.key"
              @click="chooseEpisode(e.key)"
            >
              {{ e.label }}
            </button>
          </div>
        </section>
      </div>
      <dialog ref="options" class="options" aria-label="播放设置">
        <h2>播放设置</h2>
        <label
          >缓冲模式
          <select v-model="buffering.mode" @change="applyBuffer">
            <option value="fast">极速启动</option>
            <option value="auto">智能缓冲</option>
            <option value="large">大缓冲防卡顿</option>
            <option value="custom">自定义</option>
          </select>
        </label>
        <label v-if="buffering.mode === 'custom'"
          >目标秒数
          <input type="number" min="15" max="240" v-model.number="buffering.seconds" @change="applyBuffer" />
        </label>
        <p>适用于网页 HLS 播放。缓冲目标随倍速调整，实际长度受可用带宽和内存影响。</p>
        <button class="primary" @click="options?.close()">完成</button>
      </dialog>
      <section class="about panel">
        <h2>影片简介</h2>
        <p v-if="film.director">导演　{{ film.director }}</p>
        <p v-if="film.actors">主演　{{ film.actors }}</p>
        <p>{{ film.synopsis || '暂无简介' }}</p>
      </section>
    </template>
  </main>
</template>
<style scoped>
.cinema {
  width: 94%;
  max-width: 1580px;
  margin: 24px auto 40px;
}
.top {
  color: #b6bfcf;
  margin-bottom: 20px;
}
.theater {
  display: grid;
  grid-template-columns: minmax(0, 1fr) clamp(308px, 25vw, 390px);
  gap: 24px;
}
.left {
  min-width: 0;
}
.info {
  margin: 18px 0 7px;
}
.info button {
  flex-shrink: 0;
  color: var(--accent);
}
.info h1 span {
  font-size: 15px;
  color: var(--muted);
  font-weight: 400;
  margin-left: 6px;
}
.under {
  color: #a9b2c1;
  font-size: 13px;
}
.under span {
  color: var(--accent);
  margin-right: 12px;
}
.resume {
  font-size: 13px;
  margin: 8px 0;
  color: var(--accent);
}
.selection,
.about {
  padding: 22px;
}
.selection {
  display: flex;
  flex-direction: column;
}
.selection svg {
  color: var(--accent);
}
.providers,
.episodes {
  display: flex;
  gap: 9px;
  flex-wrap: wrap;
  margin: 16px 0 25px;
  align-content: start;
}
.episodes {
  height: 0;
  flex: auto;
  overflow: auto;
  margin-bottom: 0;
  scrollbar-width: thin;
  scrollbar-color: #414650 transparent;
}
.selection button {
  padding: 10px 14px;
  background: #222831;
  min-width: 72px;
  border-radius: 8px;
  border: 1px solid transparent;
  color: #cbd2dc;
}
.providers button {
  flex: 1;
}
.selection .chosen,
.selection button:hover {
  background: #16382f;
  border-color: #275b4d;
  color: var(--accent);
}
.about {
  margin-top: 23px;
  line-height: 1.9;
}
.about p {
  margin-top: 8px;
  color: #acb4bf;
}
@media (max-width: 850px) {
  .theater {
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
  }
  .episodes {
    height: auto;
    max-height: 250px;
  }
  .selection,
  .about {
    padding: 16px;
  }
  .cinema {
    margin-top: 16px;
  }
  .top {
    margin-bottom: 14px;
  }
  .selection button {
    font-size: 13px;
    padding: 9px 12px;
  }
  .info {
    margin-top: 12px;
  }
  .about {
    margin-top: 16px;
  }
}
.options {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 24px;
  max-width: min(360px, 92%);
}
.options::backdrop {
  background: #0009;
}
.options label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 16px;
}
.options p {
  color: #acb4bf;
  margin: 18px 0;
  font-size: 13px;
}
.options button {
  width: 100%;
  padding: 10px;
  background: var(--accent);
  color: #10251f;
  border-radius: 8px;
}
.cache-note,
.under {
  font-size: 13px;
  gap: 12px;
  flex-wrap: wrap;
}
.cache-note {
  margin-top: 10px;
  color: #a9b2c1;
  justify-content: flex-start;
}
.selection .measure {
  padding: 5px 10px;
  font-size: 13px;
}
.smart-source {
  margin-top: 12px;
}
.smart-source select,
.smart-source button {
  font-size: 13px;
  padding: 7px 10px;
}
.smart-source select {
  flex: 1;
}
.providers {
  margin: 12px 0 18px;
  max-height: 208px;
  overflow: auto;
}
.providers button {
  flex-basis: calc(50% - 6px);
  min-width: 0;
  padding: 9px 6px;
  flex-direction: column;
  gap: 3px;
}
.providers strong {
  font-weight: 500;
}
.providers button span,
.providers strong {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}
.providers button span {
  font-size: 11px;
  opacity: 0.86;
}
.issues {
  font-size: 12px;
  color: #ffc98d;
}
.issues span {
  display: inline-block;
  margin: 8px 8px 0 0;
}
.episodes {
  min-height: 72px;
}
</style>
