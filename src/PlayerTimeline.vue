<script setup lang="ts">
import { defineAsyncComponent, ref, watch } from 'vue'
import { position } from './vod-client'
import { timelineRatio } from './player-input'
const VideoPreview = defineAsyncComponent(() => import('./VideoPreview.vue'))

const props = defineProps<{
  path?: string
  duration: number
  displayed: number
  segments: { start: number; end: number }[]
  preview: boolean
  rotated: boolean
}>()
const emit = defineEmits<{ drag: [value?: number]; seek: [value: number] }>()
const percent = (s: number) => (props.duration ? Math.min(100, (s * 100) / props.duration) + '%' : '0%')
const hover = ref<number>()
const pointer = ref<number>()
function ratio(e: PointerEvent) {
  const bounds = (e.currentTarget as HTMLElement).getBoundingClientRect()
  return timelineRatio(bounds, e.clientX, e.clientY, props.rotated)
}
// Native touch sliders can reject movement along the rotated screen's Y axis.
// Keep the range input for keyboards and assistive technology.
function start(e: PointerEvent) {
  if (!props.duration || !e.isPrimary || e.button !== 0) return
  const slider = e.currentTarget as HTMLElement
  slider.setPointerCapture(e.pointerId)
  pointer.value = e.pointerId
  move(e)
}
function move(e: PointerEvent) {
  if (!props.duration) return
  const fraction = ratio(e)
  hover.value = e.pointerType === 'mouse' ? fraction : undefined
  if (pointer.value === e.pointerId) emit('drag', fraction * props.duration)
}
function finish(e: PointerEvent) {
  if (pointer.value !== e.pointerId) return
  pointer.value = undefined
  emit('seek', ratio(e) * props.duration)
}
function cancel() {
  if (pointer.value === undefined) return
  pointer.value = undefined
  emit('drag')
}
watch([() => props.path, () => props.rotated], cancel)
</script>
<template>
  <div
    class="timeline"
    @pointerdown="start"
    @pointermove="move"
    @pointerup="finish"
    @pointerleave="hover = undefined"
    @pointercancel="cancel"
    @lostpointercapture="cancel"
  >
    <VideoPreview
      v-if="hover !== undefined && duration && path"
      :path="path"
      :time="hover * duration"
      :style="{ left: 'clamp(70px, ' + hover * 100 + '%, 100% - 70px)' }"
      :enabled="preview"
    />
    <span
      v-if="pointer !== undefined && hover === undefined"
      class="time"
      :style="{ left: 'clamp(40px, ' + percent(displayed) + ', 100% - 40px)' }"
      >{{ position(displayed) }}</span
    >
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
      @input="emit('drag', ($event.target as HTMLInputElement).valueAsNumber)"
      @change="emit('seek', ($event.target as HTMLInputElement).valueAsNumber)"
    />
  </div>
</template>
<style scoped>
.timeline {
  position: relative;
  height: 30px;
  pointer-events: auto;
  touch-action: none;
  display: flex;
  align-items: center;
  cursor: pointer;
}
.rail {
  pointer-events: none;
  height: 4px;
  background: #ffffff40;
  width: 100%;
  position: relative;
  border-radius: 5px;
}
.time {
  position: absolute;
  bottom: 100%;
  padding: 4px 8px;
  transform: translateX(-50%);
  border-radius: 6px;
  background: #0c1019e6;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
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
  pointer-events: none;
}
.timeline:focus-within .rail,
.timeline:hover .rail {
  height: 6px;
}

.timeline:has(:focus-visible) .rail {
  outline: 2px solid white;
  outline-offset: 4px;
}
@container (max-height: 178px) {
  .timeline {
    height: 24px;
  }
}
</style>
