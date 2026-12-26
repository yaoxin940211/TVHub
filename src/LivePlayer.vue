<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  playbackMode,
  rememberMode,
  modeNames,
  routePicker,
  playbackReport,
  probeLabel,
} from './playback-client'
import { labelQuality } from './quality'
import { read, save } from './vod-client'
import { controlTimeout, playerScreen } from './player-screen'
import { Settings2, X } from '@lucide/vue'
import Artplayer from 'artplayer'
import Hls from 'hls.js'
import { RefreshCw, Radio, Signal, LoaderCircle } from '@lucide/vue'
import { type Channel, good } from './client'
const props = defineProps<{ channel: Channel }>()
const emit = defineEmits<{ playing: [name: string] }>()
const canvas = ref<HTMLDivElement>()
const screenEl = ref<HTMLDivElement>()
const { expanded, landscape, leave, fullscreenChanged } = playerScreen(() => screenEl.value)
const mobile = Artplayer.utils.isMobile || matchMedia('(pointer: coarse)').matches

function setupFullscreen(player: Artplayer) {
  if (mobile) {
    // Keep the video inline so the controls rotate with it on portrait-locked phones.
    const web = player.controls.add({
      name: 'fullscreenWeb',
      position: 'right',
      index: 60,
      html: player.icons.fullscreenWebOn,
      tooltip: '网页全屏',
      click: () => void landscape(true),
    })
    const full = player.controls.add({
      name: 'fullscreen',
      position: 'right',
      index: 70,
      click: () => void landscape(),
    })
    const stop = watch(
      expanded,
      (on) => {
        if (web) web.style.display = on ? 'none' : ''
        if (full) {
          full.replaceChildren(on ? player.icons.fullscreenOff : player.icons.fullscreenOn)
          full.title = on ? '退出全屏' : '全屏'
        }
        player.controls.show = true
      },
      { immediate: true },
    )
    player.on('destroy', stop)
    return
  }

  // Artplayer can retain the button's hover state after the player changes size.
  const controls = controlTimeout(() => {
    if (player.playing && !player.setting.show && !player.isInput) player.controls.show = false
  })
  function reveal() {
    player.controls.show = true
  }
  function scheduleHide() {
    if (player.controls.show && (player.fullscreen || player.fullscreenWeb)) controls.reset()
    else controls.cancel()
  }
  player.on('fullscreen', reveal)
  player.on('fullscreenWeb', reveal)
  player.on('control', scheduleHide)
  player.on('video:playing', scheduleHide)
  player.on('destroy', controls.cancel)
}

const current = ref(0),
  message = ref(''),
  failed = ref(false),
  quality = ref(0),
  started = ref(false)
const route = computed(() => props.channel.lines.find((x) => x.id === current.value))
let art: Artplayer | undefined,
  hls: Hls | undefined,
  seq = 0,
  timer = 0,
  muted = true,
  volume = 0.65
const tried = new Set<number>()
const mode = playbackMode()
const picker = routePicker()
const { tests, measuring } = picker
const settings = ref<HTMLDialogElement>()
const locks = ref(read<Record<string, number>>('liveLocks', {}))
const locked = computed(() => props.channel.lines.some((l) => l.id === locks.value[props.channel.name]))
const path = (id: number) => '/media/' + id + '.m3u8'
const candidates = (all = false) => {
  const last = read<Record<string, number>>('liveLast', {})[props.channel.name]
  const rows = props.channel.lines.filter(
    (l) => all || (!tried.has(l.id) && !l.isolated && !/过期|停止更新|已结束/.test(l.error)),
  )
  const valid = rows.filter((l) => good(l) || !l.checked)
  return (all || !valid.length ? rows : valid).map((l) => ({
    path: path(l.id),
    input: { ...l, last: l.id === last },
  }))
}
let report: ReturnType<typeof playbackReport> | undefined
let standby = 0,
  probeTimer = 0,
  stallAt = 0,
  stalls: number[] = []
function lock(on: boolean) {
  if (on && current.value) locks.value[props.channel.name] = current.value
  else delete locks.value[props.channel.name]
  save('liveLocks', locks.value)
}
function manual(id: number) {
  settings.value?.close()
  lock(false)
  void start(id || undefined)
}
function changeMode() {
  rememberMode(mode.value)
  if (!locked.value) void start()
}
function clearStall() {
  window.clearTimeout(probeTimer)
  stallAt = 0
  standby = 0
}

// Keep the same player and video element while selecting another stream.
// Native fullscreen and PiP belong to those elements, not to a single URL.
let connection: AbortController | undefined
let attach: ((v: HTMLVideoElement, url: string) => void) | undefined
function dispose(keepPlayer = false) {
  seq++
  connection?.abort()
  connection = undefined
  attach = undefined
  picker.cancel()
  clearStall()
  report?.stop()
  report = undefined
  window.clearTimeout(timer)
  hls?.destroy()
  hls = undefined
  if (art) {
    muted = art.video.muted
    volume = art.video.volume
    if (keepPlayer) {
      art.video.pause()
      if (art.video.hasAttribute('src')) {
        art.video.removeAttribute('src')
        art.video.load()
      }
    } else {
      if (expanded.value) leave()
      art.destroy()
      art = undefined
    }
  }
}
async function start(id?: number, automatic = false) {
  if (!automatic) tried.clear()
  dispose(true)
  const key = seq
  const t = performance.now()
  stalls = []
  started.value = false
  failed.value = false
  quality.value = 0
  message.value = automatic ? '正在切换备用线路' : '正在连接直播'
  const lines = props.channel.lines
  const fixed = id || (locked.value ? locks.value[props.channel.name] : 0)
  const pool = candidates()
  const best = fixed ? path(fixed) : await picker.pick(pool, mode.value, automatic ? 400 : 750)
  if (key !== seq) return
  const choice = lines.find((l) => path(l.id) === best) || (!automatic ? lines[0] : undefined)
  if (!choice) {
    dispose()
    failed.value = true
    message.value = '当前频道的线路暂时无法播放'
    return
  }
  current.value = choice.id
  tried.add(choice.id)
  const alternate = () => !locked.value && candidates().length > 0
  function fail() {
    if (key !== seq) return
    const switchable = alternate()
    const backup = standby
    report?.fail(switchable)
    dispose(switchable)
    if (!switchable) {
      failed.value = true
      started.value = false
      message.value = locked.value ? '锁定的线路无法播放，可切换至智能选源' : '当前频道的线路暂时无法播放'
      return
    }
    timer = window.setTimeout(() => void start(backup || undefined, true), 100)
  }
  const watchdog = (ms: number) => {
    window.clearTimeout(timer)
    timer = window.setTimeout(fail, ms)
  }
  function waiting() {
    if (stallAt) return
    stallAt = Date.now()
    stalls = stalls.filter((at) => at > stallAt - 60000)
    watchdog(alternate() ? 6500 : 14000)
    if (!alternate()) return
    probeTimer = window.setTimeout(async () => {
      if (seq !== key || !stallAt) return
      const at = stallAt
      stalls.push(at)
      const best = await picker.pick(candidates(), mode.value, 1800, true)
      if (key !== seq || !best || stallAt !== at || !tests.value[best]?.ok) return
      standby = props.channel.lines.find((l) => path(l.id) === best)?.id || 0
      watchdog(Math.max(300, (stalls.length >= 3 ? 2200 : 4100) - (Date.now() - at)))
    }, 1200)
  }
  watchdog(alternate() ? 5500 : 14000)
  const control = (connection = new AbortController())
  const opt = { signal: control.signal }
  const stream = path(choice.id)
  attach = (video, url) => {
    if (control.signal.aborted || key !== seq || url !== stream) return
    attach = undefined
    report = playbackReport(video, path(choice.id), t)
    const play = () =>
      video.play().catch((err) => {
        if (key !== seq || err.name !== 'NotAllowedError') return
        video.muted = true
        video.play().catch(() => {
          if (key === seq) {
            message.value = ''
            window.clearTimeout(timer)
          }
        })
      })
    video.addEventListener(
      'playing',
      () => {
        if (key !== seq) return
        window.clearTimeout(timer)
        clearStall()
        if (!started.value) {
          const recent = read<Record<string, number>>('liveLast', {})
          recent[props.channel.name] = choice.id
          save('liveLast', recent)
          emit('playing', props.channel.name)
        }
        started.value = true
        message.value = ''
        quality.value = video.videoHeight
      },
      opt,
    )
    video.addEventListener(
      'resize',
      () => {
        if (key === seq) quality.value = video.videoHeight
      },
      opt,
    )
    video.addEventListener(
      'waiting',
      () => {
        if (key === seq && started.value && !video.paused) waiting()
      },
      opt,
    )
    video.addEventListener(
      'pause',
      () => {
        if (key === seq && started.value) {
          window.clearTimeout(timer)
          clearStall()
        }
      },
      opt,
    )
    video.addEventListener('ended', fail, opt)
    // Artplayer retries its original URL on a delayed error callback.
    // This connection already has its own watchdog and fallback policy.
    video.addEventListener(
      'error',
      (event) => {
        event.stopImmediatePropagation()
        fail()
      },
      { ...opt, capture: true },
    )
    if (Hls.isSupported()) {
      const h = (hls = new Hls({
        maxBufferLength: 22,
        backBufferLength: 15,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 7,
      }))
      h.on(Hls.Events.ERROR, (_, e) => {
        if (e.fatal) {
          console.warn('播放线路异常', e.details, e.error?.message)
          fail()
        }
      })
      h.on(Hls.Events.MANIFEST_PARSED, play)
      h.loadSource(url)
      h.attachMedia(video)
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url
      play()
    } else fail()
  }
  if (art) {
    art.url = stream
    return
  }
  art = new Artplayer({
    container: canvas.value!,
    url: stream,
    type: 'm3u8',
    lang: 'zh-cn',
    isLive: true,
    theme: '#33e3b2',
    volume,
    muted,
    autoplay: false,
    playsInline: true,
    pip: true,
    fullscreen: !mobile,
    fullscreenWeb: !mobile,
    hotkey: false,
    autoSize: false,
    mutex: false,
    customType: {
      m3u8(video, url) {
        attach?.(video, url)
      },
    },
  })
  setupFullscreen(art)
}
onMounted(() => start())
watch(
  () => props.channel,
  (channel, prev) => {
    if (channel.name !== prev.name || (current.value && !route.value)) start()
  },
)
onBeforeUnmount(() => dispose())
function toggle() {
  art?.toggle()
}
defineExpose({ toggle, start })
</script>
<template>
  <div ref="screenEl" class="screen" :class="{ expanded }" @fullscreenchange="fullscreenChanged">
    <div ref="canvas" class="canvas stage"></div>
    <div class="onair" v-if="started && !expanded"><i></i>直播中</div>
    <div class="connecting" v-if="message">
      <Radio v-if="failed" :size="42" /><LoaderCircle v-else class="spin" :size="32" />
      {{ message }}
      <button v-if="failed" @click="start()"><RefreshCw :size="15" />重新播放</button>
    </div>
  </div>
  <div class="routes">
    <span class="sig"
      ><Signal :size="17" />{{ labelQuality(quality, route?.codec, route?.hdr) || '直播' }}</span
    >
    <select
      aria-label="播放线路"
      :value="current"
      @change="manual(Number(($event.target as HTMLSelectElement).value))"
    >
      <option :value="0">智能选源</option>
      <option v-for="(l, i) in channel.lines" :key="l.id" :value="l.id" :title="l.source + ' #' + l.id">
        {{ locked && current === l.id ? '已锁定' : '线路 ' + (i + 1) }} ·
        {{ good(l) ? labelQuality(l.height, l.codec, l.hdr) : l.checked ? '失败' : '待测' }}
      </option>
    </select>
    <button title="选源设置" aria-label="选源设置" @click="settings?.showModal()">
      <Settings2 :size="17" />
    </button>
    <button title="重新连接" aria-label="重新连接" @click="start(current)"><RefreshCw :size="17" /></button>
  </div>
  <dialog ref="settings" class="line-settings" aria-label="直播选源">
    <div class="row">
      <h2>直播选源</h2>
      <button aria-label="关闭" @click="settings?.close()"><X :size="18" /></button>
    </div>
    <div class="row">
      <select aria-label="直播选源偏好" v-model="mode" @change="changeMode">
        <option v-for="(name, id) in modeNames" :key="id" :value="id">{{ name }}</option>
      </select>
      <button
        v-if="channel.lines[0]?.recheckAt !== undefined"
        class="secondary"
        :disabled="measuring"
        @click="picker.testAll(candidates(true))"
      >
        {{ measuring ? '测速中…' : '线路测速' }}
      </button>
    </div>
    <label
      ><input type="checkbox" :checked="locked" @change="lock(!locked)" />
      锁定本频道当前线路，关闭自动换源</label
    >
    <button
      v-for="(l, i) in channel.lines"
      :key="l.id"
      class="line-row"
      :class="{ teal: l.id === current }"
      @click="manual(l.id)"
    >
      <strong>线路 {{ i + 1 }} · {{ l.source }}</strong>
      <span
        >{{ labelQuality(l.height, l.codec, l.hdr) }}
        {{
          probeLabel(tests[path(l.id)], !l.height) ||
          l.error ||
          (l.elapsed ? '采样 ' + l.elapsed + ' ms' : '待检测')
        }}</span
      >
      <span v-if="l.health"
        >首帧 {{ l.health.firstMs }} ms · 成功 {{ l.health.plays }} 次 · 卡顿 {{ l.health.stalls }} 次</span
      >
    </button>
  </dialog>
</template>
<style scoped>
.line-settings {
  width: min(430px, 94%);
  max-height: 80vh;
  overflow: auto;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 20px;
}
.line-settings::backdrop {
  background: #0009;
}
.line-settings .row {
  margin-bottom: 14px;
}
.line-row {
  display: grid;
  justify-content: start;
  text-align: left;
  gap: 3px;
  border-top: 1px solid var(--border);
  width: 100%;
  padding: 12px 0;
}
.line-row span,
.line-settings label {
  font-size: 13px;
  color: #adb9c8;
}
.line-settings label {
  display: block;
  margin-bottom: 12px;
}
@media (max-width: 440px) {
  .routes {
    gap: 4px;
  }
  .routes select {
    width: 93px;
  }
}
</style>
