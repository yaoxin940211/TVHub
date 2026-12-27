<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onBeforeUnmount, ref } from 'vue'
import Hls from 'hls.js'
import { mobileControls } from './client'
import { local } from './transfer-client'
import { isPhonePlayback, localPriority } from './shared/phone'
import { bufferVod, defaultBuffer, type BufferSettings } from './vod-buffer'
import {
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
import { useNext } from './playback/use-next'
import { useEpisodeSkip, type SkipSettings } from './playback/episode-skip'
import { vodWaitMs, type WaitPhase } from './playback/vod-wait'
import { recordProgress } from './playback/progress'
import { read } from './vod-client'
import { Settings2, Pin, Lock, Unlock, Smartphone } from '@lucide/vue'
import { ArrowLeft, Heart, SkipForward, RotateCcw, Layers, LayoutGrid, LoaderCircle } from '@lucide/vue'
import { type Detail, type Part, type Source, request, historyList, save, position } from './vod-client'
import { syncWarning } from './vod-client'
import Downloads from './Downloads.vue'
import { openPhone } from './phone-client'
import PlayerScreen from './PlayerScreen.vue'
import VodSettings from './VodSettings.vue'
const props = defineProps<{ id: string; back: string; liked: boolean }>()
const downloadToPhone = inject(openPhone)!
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
  lastPosition = -1,
  lastSaved = 0
let pendingTime: number | undefined
let tune: ReturnType<typeof bufferVod> | undefined
const mode = playbackMode()
const buffering = ref(read<BufferSettings>('buffer', defaultBuffer))
const locked = ref(read<string>('lock.' + props.id, ''))
const picker = routePicker()
const { tests, measuring } = picker
const options = ref<InstanceType<typeof VodSettings>>()
const skip = useEpisodeSkip(read<SkipSettings | undefined>('skip.' + props.id, undefined))
const { skipped, countdown } = skip
const series = computed(() => {
  if (!film.value || film.value.category === '电影' || !line.value || !part.value) return undefined
  return variant(line.value, part.value).kind ? undefined : film.value.name
})
const canSkipCredits = computed(
  () => !!(series.value && line.value && nextPart.value && !variant(line.value, nextPart.value).kind),
)
const cacheInfo = ref({ cached: 0, pinned: false })
const cacheMessage = ref('')
let report: ReturnType<typeof playbackReport> | undefined
let stallTimer = 0,
  waitingSince = 0,
  stalls: number[] = [],
  expectedDuration = 0,
  lastCheck = 0
let standby: Choice | undefined
let cacheTimer = 0

const { prepared, cancelNext, preloadNext, selectedNext } = useNext(
  line,
  nextPart,
  speed,
  () => !!waitingSince,
  (source, episode) => select(source, episode, undefined, undefined, 1200),
)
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
    ? isPhonePlayback(ep.local)
      ? '手机下载中心'
      : '已下载'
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
function applySettings(buffer: BufferSettings, settings: SkipSettings) {
  buffering.value = buffer
  save('buffer', buffering.value)
  tune?.(speed.value, buffering.value)
  if (!series.value) return
  skip.apply(settings, video.value)
  save('skip.' + props.id, settings)
  cancelNext()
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
    await start(choice.source, choice.episode, canSave ? video.value?.currentTime : pendingTime)
}
function resetWait() {
  window.clearTimeout(stallTimer)
  waitingSince = 0
  standby = undefined
}
function startEpisode(source: Source, episode: Part) {
  if (!locked.value) {
    for (const choice of optionsFor(source, episode)) {
      if (localPriority(choice.episode.local) <= localPriority(episode.local)) continue
      source = choice.source
      episode = choice.episode
    }
  }
  void start(source, episode)
}
function chooseEpisode(key: string) {
  const episode = line.value?.episodes.find((e) => e.key === key)
  if (episode && line.value) {
    screen.value?.focus()
    startEpisode(line.value, episode)
  }
}
function chooseNext() {
  screen.value?.focus()
  playNext()
}
function playNext() {
  if (!line.value || !nextPart.value) return
  const chosen = selectedNext()
  if (chosen && (!locked.value || locked.value === chosen.source.id))
    void start(chosen.source, chosen.episode)
  else startEpisode(line.value, nextPart.value)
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
  // 暂停后退出时，避免覆盖其他页面更新或删除的记录。
  if (v.paused && !finished && !syncWarning.value && lastPosition === v.currentTime) return
  recordProgress(props.id, film.value?.category === '电影', line.value, part.value, v, finished)
  lastPosition = v.currentTime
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
  lastPosition = -1
  tune = undefined
  hls?.destroy()
  hls = undefined
}
async function start(
  source: Source,
  episode: Part,
  offset?: number,
  fallback = false,
  startedAt = performance.now(),
) {
  remember()
  const volume = video.value?.volume ?? 1
  const muted = video.value?.muted ?? false
  release()
  skip.reset(fallback || (offset !== undefined && part.value?.key === episode.key))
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
  notice.value = ''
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
  if (!episode.local || isPhonePlayback(episode.local))
    report = playbackReport(v, episode.local || episode.path, startedAt)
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
  let phase: WaitPhase = 'start'
  let began = performance.now()
  let lastProgress = began
  const progress = () => {
    lastProgress = performance.now()
  }
  const checkWait = () => {
    if (!current() || failing) return
    clearTimeout(watchdog)
    const now = performance.now()
    const backup = !alternates().length ? 'none' : standby ? 'ready' : 'possible'
    const remaining = vodWaitMs(phase, now - began, now - lastProgress, backup, stalls.length >= 3)
    if (!remaining) return void fail()
    watchdog = window.setTimeout(checkWait, remaining)
  }
  const waitFor = (next: WaitPhase) => {
    phase = next
    began = lastProgress = performance.now()
    checkWait()
  }
  checkWait()
  // 原生 HLS 和 MP4 通过媒体元素报告进度。空转的 progress 事件不续期。
  let bufferedEnd = 0
  v.onprogress = () => {
    if (!v.buffered.length) return
    const end = v.buffered.end(v.buffered.length - 1)
    if (end > bufferedEnd) progress()
    bufferedEnd = end
  }
  v.onerror = () => void fail()
  let positioning = false
  v.onloadedmetadata = () => {
    if (!current() || failing) return
    progress()
    if (fallback && expectedDuration && !compatible(undefined, undefined, expectedDuration, v.duration)) {
      void fail()
      return
    }
    if (Number.isFinite(v.duration)) expectedDuration = v.duration
    v.playbackRate = speed.value
    let at = offset ?? 0
    if (series.value) at = skip.startAt(v.duration, offset)
    else if (at <= 1 || at >= v.duration - 1) return
    if (at > 0 && at < v.duration) {
      positioning = true
      v.currentTime = at
      if (!skipped.value && at > 1) notice.value = '已续播至 ' + position(at)
    }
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
    if (v.seeking) return
    waitingSince = Date.now()
    const at = waitingSince
    cancelNext()
    waitFor('stall')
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
        checkWait()
      }
    }, 1400)
  }
  v.onseeking = () => {
    if (!current()) return
    // WebKit may report the old time while the initial seek is in flight.
    if (!positioning) skip.seek(v.currentTime, v.duration)
    resetWait()
    cancelNext()
    if (canSave && !v.paused) waitFor('seek')
  }
  v.onseeked = () => {
    if (current()) {
      positioning = false
      if (canSave && (v.readyState >= 3 || v.paused)) clearTimeout(watchdog)
      remember()
    }
  }
  const finish = () => {
    if (!current()) return
    remember(true)
    canSave = false
    if (nextPart.value) playNext()
  }
  v.ontimeupdate = () => {
    if (!current() || failing) return
    if (canSave && skip.update(v, canSkipCredits.value)) return finish()
    const now = Date.now()
    if (now - lastSaved >= 3000) remember()
    if (canSave && now - lastCheck >= 1000) {
      lastCheck = now
      void preloadNext(v, canSkipCredits.value ? skip.endAt(v.duration) : v.duration)
    }
  }
  v.onended = finish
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
      startPosition: offset && offset > 1 ? offset : -1,
      progressive: true,
      startFragPrefetch: true,
      maxBufferLength: 45,
      maxMaxBufferLength: 75,
      backBufferLength: 30,
    }))
    // 只修改当前实例，让清单、密钥和分片等到服务端双出口的结果。
    for (const policy of [
      engine.config.manifestLoadPolicy,
      engine.config.playlistLoadPolicy,
      engine.config.keyLoadPolicy,
      engine.config.fragLoadPolicy,
    ]) {
      policy.default.maxTimeToFirstByteMs = 23000
      policy.default.maxLoadTimeMs = Math.max(32000, policy.default.maxLoadTimeMs)
    }
    engine.on(Hls.Events.LEVEL_LOADED, progress)
    engine.on(Hls.Events.KEY_LOADED, progress)
    engine.on(Hls.Events.FRAG_LOADED, progress)
    tune = bufferVod(engine, location.origin, buffering.value)
    tune(speed.value)
    engine.on(Hls.Events.ERROR, (_, e) => {
      if (e.fatal) fail()
    })
    engine.on(Hls.Events.MANIFEST_PARSED, () => {
      progress()
      void play()
    })
    engine.loadSource(mediaPath)
    engine.attachMedia(v)
  } else {
    v.src = isPhonePlayback(mediaPath) && report ? mediaPath + '?play=' + report.id : mediaPath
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
  const at = canSave ? video.value?.currentTime : pendingTime
  void start(source, same || defaultEpisode(source), same ? at : undefined)
}
function restart() {
  if (video.value) {
    skipped.value = 0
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
      found && saved.time > 0 ? saved.time : undefined,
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
            settings
            @settings="options?.open()"
            @choose="chooseEpisode"
            @step="playNext"
          >
            <video :key="line.id + part.path + seq" ref="video" playsinline preload="auto"></video>
            <div v-if="!message && !error && (countdown || skipped)" class="skip-prompt" role="status">
              <template v-if="countdown">
                {{ countdown }} 秒后播放下一集
                <button @click="skip.keepCredits">继续看本集</button>
              </template>
              <template v-else>
                已跳过片头 {{ position(skipped) }}
                <button @click="restart">从头看</button>
              </template>
            </div>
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
            <div class="row video-actions">
              <button
                v-if="mobileControls"
                class="phone-download"
                @click="downloadToPhone({ film, part, line })"
              >
                <Smartphone :size="16" />下载到手机
              </button>
              <button @click="options?.open()"><Settings2 :size="16" />播放设置</button>
            </div>
          </div>
          <div v-if="line.provider" class="row cache-note">
            <span v-if="isPhonePlayback(part.local)">正在播放手机下载中心的成片</span>
            <span v-else-if="part.local">正在播放服务电脑上的已下载视频</span>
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
      <VodSettings
        ref="options"
        :video="video"
        :series="series"
        :skip="skip.settings.value"
        :buffer="buffering"
        @apply="applySettings"
      />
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
.video-actions {
  gap: 16px;
  white-space: nowrap;
}
.phone-download {
  color: var(--accent);
  background: var(--soft);
  border-radius: 9px;
  padding: 0 12px;
  font-weight: 600;
  min-height: 40px;
}
.phone-download:hover {
  background: #20483f;
}
@media (max-width: 550px) {
  .video-actions {
    width: 100%;
  }
  .video-actions > button {
    min-height: 44px;
  }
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
.skip-prompt {
  position: absolute;
  right: var(--gap);
  bottom: calc(var(--edge) + var(--target) + 42px);
  z-index: 21;
  display: flex;
  align-items: center;
  padding-left: 14px;
  border-radius: 10px;
  font-variant-numeric: tabular-nums;
  background: #070c14eb;
  box-shadow: 0 2px 16px #0003;
}
.skip-prompt button {
  color: var(--accent);
  font-weight: 600;
  padding: 0 14px;
  min-height: 44px;
}
@container (max-width:620px) {
  .player:not(.expanded) .skip-prompt {
    inset: 2px auto auto 6px;
    font-size: 12px;
    padding-left: 9px;
  }
  .skip-prompt button {
    padding: 0 9px;
  }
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
