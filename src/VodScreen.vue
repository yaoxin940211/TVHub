<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  Play,
  Pause,
  Maximize,
  Minimize,
  PictureInPicture2,
  Volume2,
  VolumeX,
  LoaderCircle,
} from '@lucide/vue'
import VideoPreview from './VideoPreview.vue'
import { position } from './vod-client'

const props = defineProps<{ video?: HTMLVideoElement; speed: number; path: string }>()
defineEmits<{ speed: [value: number] }>()
const screenEl = ref<HTMLDivElement>()
const time = ref(0),
  duration = ref(0),
  scrub = ref<number>(),
  paused = ref(true),
  muted = ref(false),
  volume = ref(1)
const segments = ref<{ start: number; end: number }[]>([])
const displayed = computed(() => scrub.value ?? time.value)
const ahead = computed(() =>
  Math.max(
    0,
    Math.floor(
      (segments.value.find((s) => s.start <= time.value + 0.05 && s.end > time.value)?.end || 0) - time.value,
    ),
  ),
)
const percent = (s: number) => (duration.value ? Math.min(100, (s * 100) / duration.value) + '%' : '0%')
const expanded = ref(false),
  idle = ref(false),
  waiting = ref(false)
let timer = 0,
  seekTimer = 0
const hover = ref<number>()
function showPreview(e: PointerEvent) {
  if (!duration.value || e.pointerType !== 'mouse' || (expanded.value && !document.fullscreenElement)) return
  const bounds = (e.currentTarget as HTMLElement).getBoundingClientRect()
  hover.value = Math.max(0, Math.min(1, (e.clientX - bounds.left) / bounds.width))
}
function drag(e: Event) {
  clearTimeout(seekTimer)
  scrub.value = (e.target as HTMLInputElement).valueAsNumber
}
function skip(delta: number) {
  if (!duration.value) return
  scrub.value = Math.max(0, Math.min(displayed.value + delta, duration.value))
  clearTimeout(seekTimer)
  seekTimer = window.setTimeout(() => seek(displayed.value), 180)
  reveal()
}
function reveal() {
  idle.value = false
  clearTimeout(timer)
  timer = window.setTimeout(() => {
    idle.value = true
  }, 3000)
}
watch(
  () => props.video,
  (v, _, cleanup) => {
    clearTimeout(seekTimer)
    hover.value = undefined
    scrub.value = undefined
    waiting.value = false
    reveal()
    function update() {
      time.value = v?.currentTime || 0
      duration.value = v && Number.isFinite(v.duration) ? v.duration : 0
      paused.value = !v || v.paused
      muted.value = !!v?.muted || v?.volume === 0
      volume.value = v?.volume ?? 1
      const b = v?.buffered
      segments.value = b
        ? Array.from({ length: b.length }, (_, i) => ({ start: b.start(i), end: b.end(i) }))
        : []
    }
    update()
    if (!v) return
    const controller = new AbortController(),
      opt = { signal: controller.signal }
    for (const e of [
      'durationchange',
      'loadedmetadata',
      'timeupdate',
      'progress',
      'volumechange',
      'seeked',
      'emptied',
    ])
      v.addEventListener(e, update, opt)
    for (const e of ['playing', 'pause', 'ended'])
      v.addEventListener(
        e,
        () => {
          waiting.value = false
          update()
          reveal()
        },
        opt,
      )
    v.addEventListener(
      'waiting',
      () => {
        waiting.value = !v.paused
        update()
      },
      opt,
    )
    cleanup(() => controller.abort())
  },
  { immediate: true },
)

function toggle() {
  const v = props.video
  if (!v) return
  if (v.paused) void v.play().catch(reveal)
  else v.pause()
  reveal()
}
function seek(t: number) {
  clearTimeout(seekTimer)
  if (props.video && duration.value) props.video.currentTime = Math.min(duration.value, Math.max(0, t))
  scrub.value = undefined
  reveal()
}
function sound(level?: number) {
  const v = props.video
  if (!v) return
  if (level !== undefined) {
    v.volume = level
    v.muted = level === 0
  } else {
    if (!v.volume) v.volume = 1
    v.muted = !muted.value
  }
}
const pip = !!document.pictureInPictureEnabled
async function picture() {
  try {
    if (document.pictureInPictureElement === props.video) await document.exitPictureInPicture()
    else await props.video?.requestPictureInPicture()
  } catch {
    reveal()
  }
}
let locked = false
function unlock() {
  if (locked) {
    screen.orientation?.unlock?.()
    locked = false
  }
}
function leave() {
  expanded.value = false
  unlock()
  if (document.fullscreenElement && document.fullscreenElement === screenEl.value)
    void document.exitFullscreen().catch(() => {})
  reveal()
}
async function landscape() {
  if (expanded.value) return leave()
  const el = screenEl.value
  if (!el) return
  expanded.value = true
  reveal()
  // The rotated stage is also usable on phones without fullscreen/lock support.
  try {
    await el.requestFullscreen()
    if (!expanded.value || document.fullscreenElement !== el) return
    const orientation = screen.orientation as ScreenOrientation & {
      lock?: (mode: 'landscape') => Promise<void>
    }
    if (orientation?.lock) {
      await orientation.lock('landscape')
      locked = true
      if (!expanded.value) unlock()
    }
  } catch {
    /* fall back to the viewport */
  }
}
function fullscreenChanged() {
  if (expanded.value && !document.fullscreenElement) leave()
}
function key(e: KeyboardEvent) {
  if (e.key === 'Escape' && expanded.value) {
    leave()
    return
  }
  if (
    !screenEl.value?.contains(e.target as Node) ||
    /INPUT|SELECT|BUTTON/.test((e.target as HTMLElement).tagName)
  )
    return
  if (e.key === ' ') toggle()
  else if (e.key === 'ArrowLeft') skip(-10)
  else if (e.key === 'ArrowRight') skip(10)
  else if (e.key === 'f') void landscape()
  else return
  e.preventDefault()
}
onMounted(() => {
  document.addEventListener('fullscreenchange', fullscreenChanged)
  document.addEventListener('keydown', key)
})
onBeforeUnmount(() => {
  document.removeEventListener('fullscreenchange', fullscreenChanged)
  document.removeEventListener('keydown', key)
  if (expanded.value) leave()
  clearTimeout(seekTimer)
  clearTimeout(timer)
})
</script>
<template>
  <div
    ref="screenEl"
    class="screen vod-screen"
    tabindex="0"
    :class="{ expanded, idle: idle && !paused && !waiting && scrub === undefined }"
    @pointermove="reveal"
    @focusin="reveal"
  >
    <div class="stage">
      <slot />
      <div class="hit" @click="idle && !paused ? reveal() : toggle()" @dblclick.prevent="landscape"></div>
      <LoaderCircle v-if="waiting" class="spin loading" :size="34" />
      <div class="controls" @pointerdown="reveal">
        <div class="timeline" @pointermove="showPreview" @pointerleave="hover = undefined">
          <VideoPreview
            v-if="hover !== undefined && duration"
            :path="path"
            :time="hover * duration"
            :style="{ left: 'clamp(70px, ' + hover * 100 + '%, 100% - 70px)' }"
            :enabled="!waiting && (ahead >= 5 || paused)"
          />
          <div class="rail">
            <i
              v-for="(s, index) in segments"
              :key="index"
              class="cached"
              :style="{ left: percent(s.start), width: percent(s.end - s.start) }"
            ></i>
            <i class="played" :style="{ width: percent(displayed) }"></i>
            <i class="thumb" :style="{ left: percent(displayed) }"></i>
          </div>
          <input
            aria-label="播放进度"
            type="range"
            min="0"
            :max="duration || 1"
            step="0.1"
            :disabled="!duration"
            :value="displayed"
            :aria-valuetext="position(displayed) + ' / ' + position(duration)"
            @input="drag"
            @change="seek(($event.target as HTMLInputElement).valueAsNumber)"
            @pointercancel="scrub = undefined"
          />
        </div>
        <div class="tools">
          <button :aria-label="paused ? '播放' : '暂停'" @click="toggle">
            <component :is="paused ? Play : Pause" fill="currentColor" :size="18" />
          </button>
          <button :aria-label="muted ? '取消静音' : '静音'" @click="sound()">
            <component :is="muted ? VolumeX : Volume2" :size="20" />
          </button>
          <input
            class="volume"
            type="range"
            aria-label="音量"
            :value="muted ? 0 : volume"
            min="0"
            max="1"
            step="0.01"
            @input="sound(($event.target as HTMLInputElement).valueAsNumber)"
          />
          <span class="clock-text"
            >{{ position(displayed) }} <span>/ {{ position(duration) }}</span></span
          >
          <span class="ahead">已缓冲 {{ ahead }} 秒</span>
          <span class="space"></span>
          <select
            aria-label="播放速度"
            :value="speed"
            @change="$emit('speed', Number(($event.target as HTMLSelectElement).value))"
          >
            <option v-for="s in [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]" :key="s" :value="s">{{ s }} 倍速</option>
          </select>
          <button
            v-if="pip"
            class="pip"
            aria-label="画中画"
            title="画中画"
            :disabled="!duration"
            @click="picture"
          >
            <PictureInPicture2 :size="19" />
          </button>
          <button
            class="wide"
            :title="expanded ? '退出横屏' : '横屏全屏'"
            :aria-pressed="expanded"
            @click="landscape"
          >
            <component :is="expanded ? Minimize : Maximize" :size="18" />{{ expanded ? '退出横屏' : '横屏' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
<style scoped>
.vod-screen {
  outline-offset: 3px;
}
.stage,
.hit {
  position: absolute;
  inset: 0;
}
.stage {
  container-type: inline-size;
  background: #000;
}
.hit {
  cursor: pointer;
  touch-action: manipulation;
}
.loading {
  position: absolute;
  top: calc(50% - 17px);
  left: calc(50% - 17px);
  pointer-events: none;
  color: var(--accent);
  filter: drop-shadow(0 1px 6px #000);
}
.controls {
  position: absolute;
  inset: auto 0 0;
  z-index: 20;
  padding: 32px 18px 9px;
  color: white;
  background: linear-gradient(transparent, #000b 52%, #000e);
  transition: opacity 0.18s;
  pointer-events: none;
}
.tools,
.timeline {
  pointer-events: auto;
}
.idle:not(:has(:focus-visible)) .controls {
  opacity: 0;
}
.idle:not(:has(:focus-visible)) .controls * {
  pointer-events: none;
}
.timeline {
  position: relative;
  height: 26px;
  display: flex;
  align-items: center;
  cursor: pointer;
}
.rail {
  height: 5px;
  background: #ffffff40;
  width: 100%;
  position: relative;
  border-radius: 5px;
}
.rail i {
  position: absolute;
  height: 100%;
  border-radius: inherit;
}
.cached {
  background: #b1dafa;
}
.played {
  background: var(--accent);
}
.thumb {
  top: 50%;
  transform: translate(-50%, -50%);
  background: var(--accent);
  width: 12px;
  height: 12px !important;
  border-radius: 50% !important;
  box-shadow: 0 0 3px #0006;
}
.timeline input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
  touch-action: none;
}
.timeline:focus-within .rail,
.timeline:hover .rail {
  height: 7px;
}
.tools {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tools button {
  min-width: 34px;
  height: 36px;
}
.tools .wide {
  padding: 0 6px;
  gap: 6px;
}
.tools select {
  border: 0;
  background: transparent;
  font-size: inherit;
  color: inherit;
  padding: 5px 2px;
}
.tools option {
  background: #15191f;
}
.tools select:focus-visible {
  outline: 2px solid var(--accent);
}
.volume {
  accent-color: var(--accent);
  padding: 0;
  width: 70px;
  margin: 0 6px 0 0;
  cursor: pointer;
}
.clock-text span {
  color: #c2c8d1;
}
.ahead {
  margin-left: 10px;
  color: #b1dafa;
  font-size: 12px;
}
.space {
  flex: 1;
}
.expanded {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  height: 100dvh;
  aspect-ratio: auto;
  border-radius: 0;
  z-index: 10000;
}
:global(body:has(.vod-screen.expanded)) {
  overflow: hidden;
}
.expanded .controls {
  padding-bottom: max(10px, env(safe-area-inset-bottom));
  padding-inline: max(20px, env(safe-area-inset-left), env(safe-area-inset-right));
}
@media (orientation: portrait) {
  .expanded .stage {
    width: 100vh;
    width: 100dvh;
    height: 100vw;
    height: 100dvw;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%) rotate(90deg);
  }
  .expanded .controls {
    padding-inline: max(20px, env(safe-area-inset-top), env(safe-area-inset-bottom));
  }
}
@container (max-width:650px) {
  .volume,
  .pip {
    display: none;
  }
  .controls {
    padding: 18px 10px 4px;
  }
  .tools {
    gap: 3px;
    font-size: 12px;
  }
}
@container (max-width:510px) {
  .ahead {
    position: absolute;
    right: 10px;
    bottom: 65px;
    font-size: 11px;
    padding: 2px 6px;
    border-radius: 4px;
    background: #050608a8;
    pointer-events: none;
  }
  .tools {
    gap: 0;
  }
  .tools .wide {
    padding: 0 2px;
  }
  .tools button {
    min-width: 32px;
  }
  .clock-text {
    font-size: 11px;
  }
}
@container (max-width:350px) {
  .clock-text span {
    display: none;
  }
}
</style>
