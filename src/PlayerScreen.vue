<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Component } from 'vue'
import {
  ArrowLeft,
  CircleHelp,
  FastForward,
  Gauge,
  ListVideo,
  LoaderCircle,
  Maximize,
  Minimize,
  Monitor,
  Pause,
  PictureInPicture2,
  Play,
  Rewind,
  Scan,
  Settings2,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from '@lucide/vue'
import PlayerTimeline from './PlayerTimeline.vue'
import PlayerHelp from './PlayerHelp.vue'
import PlayerList from './PlayerList.vue'
import { mobileControls } from './client'
import { controlTimeout, playerScreen } from './player-screen'
import { inPlayer, playerKey, seekTarget, soundControl, wheelSteps } from './player-input'
import { playerGestures } from './player-gestures'
import { mediaControls } from './player-session'
import { usePlayerMedia, togglePicture } from './player-media'
import { position } from './vod-client'

const props = defineProps<{
  video?: HTMLVideoElement
  title: string
  path?: string
  live?: boolean
  canNext?: boolean
  settings?: boolean
  items?: { key: string; label: string; detail?: string }[]
  selected?: string
  busy?: boolean
}>()
const emit = defineEmits<{ step: [direction: -1 | 1]; choose: [key: string]; settings: [] }>()
const screenEl = ref<HTMLDivElement>()
const lastControl = ref<HTMLButtonElement>()
const { expanded, landscape, leave, fullscreenChanged } = playerScreen(
  () => screenEl.value,
  () => props.video,
)
const panel = ref<'help' | 'list'>()
const fill = ref(false),
  idle = ref(false)
const scrub = ref<number>()
const speeds = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]
const hint = shallowRef<{ icon: Component; text: string; level?: number }>()
let hintTimer = 0,
  seekTimer = 0
const controls = controlTimeout(() => {
  idle.value = true
})
function reveal() {
  idle.value = false
  controls.reset()
}
const { time, duration, height, rate, paused, waiting, muted, volume, pip, segments, ahead } = usePlayerMedia(
  () => props.video,
  !!props.live,
  reveal,
)
const displayed = computed(() => scrub.value ?? time.value)
function tell(icon: Component, text: string, level?: number) {
  hint.value = { icon, text, level }
  clearTimeout(hintTimer)
  hintTimer = window.setTimeout(() => {
    hint.value = undefined
  }, 1100)
  reveal()
}
function focus() {
  screenEl.value?.focus({ preventScroll: true })
}
function focusPlayback() {
  focus()
  const el = screenEl.value
  if (!el || expanded.value) return
  const box = el.getBoundingClientRect()
  if (box.bottom < box.height / 2 || box.top >= window.innerHeight) el.scrollIntoView({ block: 'nearest' })
}
defineExpose({ focus: focusPlayback })
function returnFocus(e: MouseEvent) {
  if (e.detail && !panel.value && (e.target as Element).closest('button, input[type=range], .timeline'))
    focus()
}
function cycleFocus(e: KeyboardEvent) {
  if (!expanded.value || panel.value || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return
  if (e.shiftKey && e.target === screenEl.value) {
    e.preventDefault()
    lastControl.value?.focus()
  } else if (!e.shiftKey && e.target === lastControl.value) {
    e.preventDefault()
    focus()
  }
}
function showPanel(name?: 'help' | 'list') {
  panel.value = name
  hint.value = undefined
  if (!name) void nextTick(focus)
  reveal()
}
function choose(key: string) {
  showPanel()
  if (key !== props.selected) emit('choose', key)
}
function toggle() {
  const v = props.video
  if (!v || props.busy) return
  if (v.paused) void v.play().catch(() => tell(Play, '请点击播放'))
  else v.pause()
  reveal()
}
function drag(value?: number) {
  clearTimeout(seekTimer)
  scrub.value = value
  reveal()
}
function seek(t: number) {
  const target = seekTarget(t, 0, duration.value)
  drag()
  if (props.video && target !== undefined) props.video.currentTime = target
}
function preview(delta: number, from = time.value) {
  const target = seekTarget(from, delta, duration.value)
  if (target === undefined) return
  drag(target)
  tell(delta < 0 ? Rewind : FastForward, position(target) + ' / ' + position(duration.value))
}
function skip(direction: -1 | 1) {
  if (props.live) {
    emit('step', direction)
    reveal()
  } else if (duration.value) {
    preview(direction * 10, displayed.value)
    seekTimer = window.setTimeout(() => seek(displayed.value), 180)
  }
}

const sound = soundControl()
const adjustable = ref(true)
function audio(kind: 'toggle' | 'step' | 'set', value = 0) {
  const v = props.video
  if (!v) return
  const changed = kind === 'toggle' ? sound.toggle(v) : sound[kind](v, value)
  if (!changed) {
    adjustable.value = false
    tell(Volume2, '请用设备音量键')
    return
  }
  const silent = v.muted || !v.volume
  tell(
    silent ? VolumeX : Volume2,
    silent ? '已静音' : '音量 ' + Math.round(v.volume * 100) + '%',
    silent ? 0 : v.volume,
  )
}
const steps = wheelSteps()
function wheel(e: WheelEvent) {
  if (!e.deltaY || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  e.preventDefault()
  const direction = steps(e.deltaY, e.deltaMode, e.timeStamp)
  if (direction) audio('step', direction)
}
function speed(value: number) {
  const v = props.video
  if (!v || props.live) return
  try {
    v.playbackRate = value
    v.defaultPlaybackRate = value
    tell(Gauge, v.playbackRate + ' 倍速')
  } catch {
    tell(Gauge, '设备不支持该倍速')
  }
}
async function picture() {
  if (!props.video) return
  try {
    await togglePicture(props.video)
  } catch {
    tell(PictureInPicture2, '当前无法开启画中画')
  }
}
const portrait = matchMedia('(orientation: portrait)')
const rotated = ref(false)
function orientation() {
  rotated.value =
    expanded.value &&
    portrait.matches &&
    (navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches)
}
const gestures = playerGestures({
  live: !!props.live,
  expanded: () => expanded.value,
  rotated: () => rotated.value,
  volume: () => props.video?.volume ?? 1,
  position: () => displayed.value,
  duration: () => duration.value,
  adjust: (level) => audio('set', level),
  preview,
  skip,
  toggle,
  commit(cancel) {
    if (cancel) {
      drag()
      hint.value = undefined
    } else if (scrub.value !== undefined) seek(scrub.value)
  },
  fullscreen: () => void landscape(),
  tap() {
    if (idle.value || paused.value || waiting.value) reveal()
    else idle.value = true
  },
})
function key(e: KeyboardEvent) {
  const el = screenEl.value
  if (!el || !inPlayer(e, el)) return
  const action = playerKey(e, !!props.live)
  if (!action || (panel.value && action !== 'escape' && action !== panel.value)) return
  if (action === 'escape' && !expanded.value && !panel.value) return
  if (action === 'list' && !props.items?.length) return
  e.preventDefault()
  if (action === 'ignore') return
  reveal()
  switch (action) {
    case 'escape':
      if (panel.value) showPanel()
      else leave()
      break
    case 'help':
    case 'list':
      showPanel(panel.value ? undefined : action)
      break
    case 'toggle':
      toggle()
      break
    case 'play':
      if (paused.value) toggle()
      break
    case 'pause':
      if (!paused.value) toggle()
      break
    case 'mute':
      audio('toggle')
      break
    case 'louder':
    case 'quieter':
      audio('step', action === 'louder' ? 1 : -1)
      break
    case 'fullscreen':
    case 'web':
      void landscape(action === 'web')
      break
    case 'rewind':
    case 'previous':
      skip(-1)
      break
    case 'forward':
    case 'next':
      skip(1)
      break
    case 'start':
    case 'percent': {
      const target = action === 'start' ? 0 : (Number(e.key) * duration.value) / 10
      if (duration.value) {
        tell(target < time.value ? Rewind : FastForward, position(target) + ' / ' + position(duration.value))
        seek(target)
      }
      break
    }
    case 'slower':
    case 'faster':
      speed(Math.min(2, Math.max(0.5, rate.value + (action === 'faster' ? 0.25 : -0.25))))
      break
  }
}

watch(
  () => props.video,
  (v, _, cleanup) => {
    gestures.cancel()
    drag()
    hint.value = undefined
    if (!v) return
    let clearSession: (() => void) | undefined
    function bindSession() {
      if (!v) return
      clearSession = mediaControls(v, {
        title: props.title,
        live: !!props.live,
        canNext: !!props.canNext,
        step: (direction) => emit('step', direction),
        seek,
      })
    }
    if (!v.paused) bindSession()
    v.addEventListener('play', bindSession)
    cleanup(() => {
      v.removeEventListener('play', bindSession)
      clearSession?.()
    })
  },
  { immediate: true },
)
watch(expanded, (on) => {
  gestures.cancel()
  panel.value = undefined
  if (!on) fill.value = false
  orientation()
  reveal()
  focus()
})
onMounted(() => {
  document.addEventListener('fullscreenchange', fullscreenChanged)
  document.addEventListener('keydown', key)
  window.addEventListener('resize', orientation)
  if (screenEl.value?.closest('dialog[open]')) focus()
})
onBeforeUnmount(() => {
  document.removeEventListener('fullscreenchange', fullscreenChanged)
  document.removeEventListener('keydown', key)
  window.removeEventListener('resize', orientation)
  gestures.cancel()
  if (expanded.value) leave()
  clearTimeout(hintTimer)
  clearTimeout(seekTimer)
  controls.cancel()
})
</script>
<template>
  <div
    ref="screenEl"
    class="screen player"
    :class="{
      expanded,
      rotated,
      fill,
      live,
      busy,
      'has-hint': !!hint,
      idle: idle && !paused && !waiting && !panel && !busy && scrub === undefined,
    }"
    role="region"
    :aria-label="title + '播放器'"
    tabindex="0"
    @pointermove="$event.pointerType === 'mouse' && reveal()"
    @focusin="reveal"
    @keydown.tab="cycleFocus"
    @click="returnFocus"
  >
    <div class="stage">
      <slot />
      <div class="hit" v-on="gestures.events" @wheel="expanded && wheel($event)"></div>
      <LoaderCircle v-if="waiting && !busy && !hint" class="spin loading" :size="34" />
      <div class="controls" :inert="!!panel" @pointerdown="reveal">
        <div class="player-top">
          <button
            v-if="expanded"
            class="back"
            title="返回窗口播放 (Esc)"
            aria-label="返回窗口播放"
            @click="leave"
          >
            <ArrowLeft :size="23" />
          </button>
          <span v-if="live && !busy" class="broadcast"><i></i>直播中</span>
          <strong v-if="expanded || live">{{ title }}</strong>
          <span v-if="!expanded && !live && !busy && duration" class="compact-ahead"
            >已缓冲 {{ ahead }} 秒</span
          >
          <span class="space"></span>
          <span v-if="height && expanded" class="quality">{{ height }}P</span>
          <button
            v-if="expanded"
            :aria-label="fill ? '完整显示' : '铺满屏幕'"
            :title="fill ? '完整显示' : '铺满屏幕'"
            :aria-pressed="fill"
            @click="fill = !fill"
          >
            <Scan :size="20" />
          </button>
          <button
            v-if="expanded && settings"
            title="播放设置"
            aria-label="播放设置"
            @click.stop="emit('settings')"
          >
            <Settings2 :size="20" />
          </button>
          <button
            v-if="items?.length"
            class="playlist"
            :aria-label="live ? '频道列表' : '选集'"
            :title="live ? '频道列表 (P)' : '选集 (P)'"
            @click="showPanel('list')"
          >
            <ListVideo :size="21" /><span>{{ live ? '频道' : '选集' }}</span>
          </button>
          <button
            v-if="!mobileControls"
            title="操作说明 (?)"
            aria-label="操作说明"
            @click="showPanel('help')"
          >
            <CircleHelp :size="20" />
          </button>
        </div>
        <div class="bottom">
          <PlayerTimeline
            v-if="!live && !busy"
            :path="path"
            :duration="duration"
            :displayed="displayed"
            :segments="segments"
            :preview="!waiting && (ahead >= 5 || paused)"
            :rotated="rotated"
            @drag="drag"
            @seek="seek"
          />
          <div class="tools">
            <div class="transport" v-if="!busy">
              <button
                :aria-label="live ? '上一频道' : '后退 10 秒'"
                :title="live ? '上一频道 (←)' : '后退 10 秒 (←)'"
                :disabled="!live && !duration"
                @click="skip(-1)"
              >
                <component :is="live ? SkipBack : Rewind" :size="20" />
              </button>
              <button
                class="play"
                :aria-label="paused ? '播放' : '暂停'"
                :title="(paused ? '播放' : '暂停') + ' (空格)'"
                @click="toggle"
              >
                <component :is="paused ? Play : Pause" fill="currentColor" :size="22" />
              </button>
              <button
                :aria-label="live ? '下一频道' : '前进 10 秒'"
                :title="live ? '下一频道 (→)' : '前进 10 秒 (→)'"
                :disabled="!live && !duration"
                @click="skip(1)"
              >
                <component :is="live ? SkipForward : FastForward" :size="20" />
              </button>
            </div>
            <button v-if="canNext && expanded" title="下一集" aria-label="下一集" @click="emit('step', 1)">
              <SkipForward :size="20" />
            </button>
            <div class="audio" @wheel="wheel">
              <button
                :aria-label="muted ? '取消静音' : '静音'"
                :title="(muted ? '取消静音' : '静音') + ' (M)'"
                @click="audio('toggle')"
              >
                <component :is="muted ? VolumeX : Volume2" :size="21" />
                <span v-if="muted && live" class="unmute">开启声音</span>
              </button>
              <input
                v-if="adjustable"
                class="volume"
                type="range"
                aria-label="音量"
                :value="muted ? 0 : volume"
                min="0"
                max="1"
                step="0.05"
                :aria-valuetext="muted ? '已静音' : Math.round(volume * 100) + '%'"
                :style="{ '--level': (muted ? 0 : volume * 100) + '%' }"
                @input="audio('set', ($event.target as HTMLInputElement).valueAsNumber)"
              />
            </div>
            <span v-if="!live" class="clock-text"
              >{{ position(displayed) }} <span>/ {{ position(duration) }}</span></span
            >
            <span v-if="!live && duration" class="ahead">已缓冲 {{ ahead }} 秒</span>
            <span class="space"></span>
            <select
              v-if="!live"
              aria-label="播放速度"
              title="播放速度 ([ / ])"
              :value="rate"
              @change="speed(Number(($event.target as HTMLSelectElement).value))"
            >
              <option v-for="s in speeds" :key="s" :value="s">{{ s }} 倍速</option>
            </select>
            <button
              v-if="pip"
              class="pip"
              aria-label="画中画"
              title="画中画"
              :disabled="!height"
              @click="picture"
            >
              <PictureInPicture2 :size="21" />
            </button>
            <button
              v-if="!expanded"
              class="web"
              aria-label="网页全屏"
              title="网页全屏 (W)"
              @click="landscape(true)"
            >
              <Monitor :size="20" />
            </button>
            <button
              ref="lastControl"
              class="wide"
              :aria-label="expanded ? '退出全屏' : '全屏'"
              :title="expanded ? '退出全屏 (Esc)' : '全屏 (F)'"
              :aria-pressed="expanded"
              @click="landscape()"
            >
              <component :is="expanded ? Minimize : Maximize" :size="21" />
            </button>
          </div>
        </div>
      </div>
      <div class="feedback" role="status" aria-atomic="true">
        <div class="notice" v-if="hint">
          <component :is="hint.icon" :size="21" />
          <span>{{ hint.text }}</span>
          <i v-if="hint.level !== undefined"><b :style="{ width: hint.level * 100 + '%' }"></b></i>
        </div>
      </div>
      <PlayerHelp v-if="panel === 'help'" :live="!!live" :has-list="!!items?.length" @close="showPanel()" />
      <PlayerList
        v-if="panel === 'list' && items"
        :title="live ? '频道列表' : '选集'"
        :items="items"
        :selected="selected"
        @choose="choose"
        @close="showPanel()"
      />
    </div>
  </div>
</template>
<style scoped>
.player {
  outline-offset: 3px;
  color: #fff;
}
.stage,
.hit,
.controls {
  position: absolute;
  inset: 0;
}
.stage {
  container-type: size;
  background: #000;
  color: white;
  user-select: none;
  -webkit-user-select: none;
  -webkit-tap-highlight-color: transparent;
}
.stage :slotted(video) {
  width: 100%;
  height: 100%;
  display: block;
  object-fit: contain;
  background: black;
}
.fill :slotted(video) {
  object-fit: cover;
}
.hit {
  cursor: pointer;
  touch-action: pan-y pinch-zoom;
}
.expanded .hit {
  touch-action: none;
}
.loading,
.feedback {
  position: absolute;
  inset: 0;
  margin: auto;
  pointer-events: none;
  z-index: 22;
}
.loading {
  color: var(--accent);
  filter: drop-shadow(0 1px 6px #000);
}
.feedback {
  display: grid;
  place-items: center;
}
.notice {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 8px 10px;
  align-items: center;
  padding: 12px 16px;
  background: #070c14df;
  border-radius: 12px;
  font-variant-numeric: tabular-nums;
  font-size: 16px;
  font-weight: 600;
  box-shadow: 0 2px 16px #0003;
}
.notice svg {
  color: var(--accent);
}
.notice i {
  grid-column: 1/-1;
  height: 4px;
  background: #ffffff42;
  border-radius: 4px;
}
.notice b {
  display: block;
  height: 100%;
  background: var(--accent);
  border-radius: inherit;
}
.stage {
  --target: 40px;
  --gap: 14px;
  --edge: 8px;
}
.controls {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  z-index: 20;
  transition: opacity 0.16s;
  pointer-events: none;
  text-shadow: 0 1px 4px #0009;
  font-size: 14px;
}
.controls :is(button, select, .audio) {
  pointer-events: auto;
}
.controls[inert] {
  visibility: hidden;
}
.busy .tools > :not(.space, .wide, .web) {
  display: none;
}
.idle .controls:not(:focus-within) {
  opacity: 0;
}
.idle .controls:not(:focus-within) :deep(*) {
  pointer-events: none;
}
.expanded.idle .hit {
  cursor: none;
}
.tools,
.player-top,
.audio,
.transport,
.broadcast {
  display: flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.player-top {
  padding: var(--edge) var(--gap) 30px;
  background: linear-gradient(#000a 0%, transparent);
}
.controls button.playlist {
  padding: 0 8px;
  font-size: 14px;
}
.player-top strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 600;
  font-size: 16px;
  margin-left: 8px;
}
.broadcast {
  gap: 7px;
  font-size: 13px;
  font-weight: 600;
  padding: 3px 9px;
  border-radius: 6px;
  background: #07181499;
}
.broadcast i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
}
.quality {
  margin-inline: 6px;
  font-weight: 600;
}
.bottom {
  background: linear-gradient(transparent, #0009 46%, #000d);
  padding: 28px var(--gap) var(--edge);
}
.space {
  flex: 1;
}
.controls button,
.tools select {
  justify-content: center;
  gap: 6px;
  height: var(--target);
  min-width: var(--target);
  border: 0;
  padding: 0;
  color: white;
  border-radius: 8px;
}
.controls button:disabled {
  opacity: 0.5;
}
.controls :is(button, select):enabled:hover,
.controls button[aria-pressed='true']:not(.wide) {
  background: #ffffff20;
  color: var(--accent);
}
.controls :focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.tools select {
  font: inherit;
  padding: 0 4px;
  background: transparent;
}
.tools option {
  background: #15191f;
}
.transport {
  gap: 0;
}
.audio {
  gap: 0;
}
.unmute {
  font-size: 13px;
  padding-right: 8px;
}
.volume {
  padding: 0;
  width: 78px;
  height: var(--target);
  margin: 0 8px 0 4px;
  cursor: pointer;
  border: 0;
  appearance: none;
  background: linear-gradient(to right, var(--accent) var(--level), #ffffff60 var(--level)) center/100% 4px
    no-repeat;
}
.volume::-webkit-slider-thumb {
  appearance: none;
  border-radius: 50%;
  width: 13px;
  height: 13px;
  background: white;
}
.volume::-moz-range-thumb {
  border: none;
  width: 13px;
  height: 13px;
  background: white;
}
.clock-text {
  font-variant-numeric: tabular-nums;
}
.clock-text span {
  color: #ddd;
}
.ahead {
  margin-left: 12px;
  font-size: 12px;
  color: #c5e5f7;
}
.compact-ahead {
  display: none;
}
.expanded .stage {
  --gap: max(22px, env(safe-area-inset-left), env(safe-area-inset-right));
  --edge: max(10px, env(safe-area-inset-bottom), env(safe-area-inset-top));
  --target: 46px;
}
.rotated .stage {
  --gap: max(20px, env(safe-area-inset-top), env(safe-area-inset-bottom));
  --edge: max(8px, env(safe-area-inset-left), env(safe-area-inset-right));
}
@container (min-width:1150px) {
  .controls {
    --target: 52px;
    font-size: 16px;
  }
  .controls button svg {
    width: 24px;
    height: 24px;
  }
  .player-top strong {
    font-size: 20px;
  }
  .volume {
    width: 106px;
  }
  .ahead {
    font-size: 14px;
  }
}
@container (max-width:850px) {
  .ahead {
    display: none;
  }
  .compact-ahead {
    display: block;
    color: #e1eefb;
    font-size: 12px;
    padding-left: 6px;
  }
}
@container (max-width:735px) {
  .volume {
    display: none;
  }
}
@container (max-width:620px) {
  .stage:has(.skip-prompt) .compact-ahead {
    visibility: hidden;
  }
  .controls,
  .feedback {
    --gap: 10px;
    --edge: 4px;
    font-size: 13px;
  }
  .tools {
    gap: 1px;
  }
  .player-top {
    padding-bottom: 12px;
  }
  .player-top strong {
    font-size: 14px;
  }
  .playlist span {
    display: none;
  }
  .controls button.playlist {
    padding: 0;
  }
  .bottom {
    padding-top: 12px;
  }
  .transport {
    position: absolute;
    left: 50%;
    top: 47%;
    transform: translate(-50%, -50%);
    gap: 28px;
  }
  .controls .transport button {
    border-radius: 50%;
    background: #05090f8c;
    width: 44px;
    height: 44px;
  }
  .controls .transport .play {
    width: 52px;
    height: 52px;
  }
  .has-hint .player-top :is(strong, .compact-ahead, .broadcast, .quality) {
    visibility: hidden;
  }
  .feedback {
    place-items: start;
    padding: var(--edge) var(--gap);
  }
  .expanded .feedback {
    padding-left: calc(48px + var(--gap));
  }
  .notice {
    font-size: 13px;
    padding: 6px 9px;
    gap: 4px 6px;
    border-radius: 8px;
    margin-top: 2px;
  }
  .notice svg {
    width: 16px;
    height: 16px;
  }
  .notice i {
    height: 3px;
  }
}
@container (max-width:410px) {
  .tools select {
    padding-inline: 0;
  }
  .player:not(.live) .web {
    display: none;
  }
  .quality {
    display: none;
  }
  .tools {
    font-size: 12px;
  }
  .expanded.has-hint .back {
    visibility: hidden;
  }
  .expanded .feedback {
    padding-left: var(--gap);
  }
  .notice {
    font-size: 12px;
  }
}
@container (max-width:345px) {
  .pip {
    display: none;
  }
  .transport {
    top: 44%;
    gap: 18px;
  }
  .controls,
  .feedback {
    --gap: 6px;
    --edge: 1px;
  }
  .notice {
    display: block;
    padding: 5px 7px;
  }
  .notice svg {
    display: none;
  }
  .notice i {
    display: block;
    margin-top: 2px;
  }
}
@container (max-width:290px) {
  .clock-text span,
  .web {
    display: none;
  }
  .controls {
    --target: 36px;
  }
}
@media (pointer: coarse) {
  .controls {
    --target: 44px;
  }
  .controls .volume {
    display: none;
  }
}
@container (max-height:178px) {
  .controls {
    --target: 36px;
  }
  .bottom,
  .player-top {
    padding-block: 0;
  }
  .player:not(.live) .transport {
    top: calc(50% - 12px);
  }
  .controls .transport button {
    width: 38px;
    height: 38px;
  }
  .controls .transport .play {
    width: 42px;
    height: 42px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .controls {
    transition: none;
  }
}
</style>
