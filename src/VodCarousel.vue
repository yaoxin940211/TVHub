<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ChevronLeft, ChevronRight, Clapperboard, Heart, Pause, Play } from '@lucide/vue'
import type { Film, RecordItem } from './vod-client'

const props = defineProps<{
  films: Film[]
  featured?: string
  liked: string[]
  history: Record<string, RecordItem>
  link: (id: string) => string
}>()
defineEmits<{ favorite: [id: string] }>()

const selected = ref('')
const index = computed(() =>
  Math.max(
    0,
    props.films.findIndex((f) => f.film === selected.value),
  ),
)
const current = computed(() => props.films[index.value])
const saved = computed(() => props.liked.includes(current.value.film))
const metadata = computed(() => {
  const { year, area, genre, category } = current.value
  return [year, area, genre?.replaceAll(',', '、') || category].filter(Boolean).join(' · ')
})
const failed = ref(new Set<string>())
const paused = ref(window.matchMedia('(prefers-reduced-motion: reduce)').matches)
const hovering = ref(false)
const focused = ref(false)

function step(delta: number) {
  const count = props.films.length
  selected.value = props.films[(index.value + delta + count) % count].film
}

let hoverTimer: number | undefined
function cancelPreview() {
  clearTimeout(hoverTimer)
  hoverTimer = undefined
}
function preview(event: PointerEvent, id: string) {
  if (event.pointerType !== 'mouse' || hoverTimer !== undefined || current.value.film === id) return
  // Skip posters the pointer only crosses on its way to another film.
  hoverTimer = window.setTimeout(() => {
    hoverTimer = undefined
    selected.value = id
  }, 90)
}
onBeforeUnmount(cancelPreview)

const autoplay = computed(() => props.films.length > 1 && !paused.value && !hovering.value && !focused.value)
watch(
  [autoplay, index],
  ([playing], _, cleanup) => {
    if (!playing) return
    const timer = window.setInterval(() => {
      if (!document.hidden) step(1)
    }, 6000)
    cleanup(() => clearInterval(timer))
  },
  { immediate: true },
)

let start: Touch | undefined
function swipe(event: TouchEvent) {
  if (!start || event.touches.length) return
  const end = event.changedTouches[0]
  const dx = end.clientX - start.clientX
  if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(end.clientY - start.clientY)) step(dx < 0 ? 1 : -1)
  start = undefined
}
</script>

<template>
  <section
    class="hero"
    aria-label="精选影片"
    aria-roledescription="轮播图"
    @focusin="focused = ($event.target as HTMLElement).matches(':focus-visible')"
    @focusout="focused = false"
    @keydown.left.prevent="step(-1)"
    @keydown.right.prevent="step(1)"
    @pointerenter="hovering = $event.pointerType === 'mouse'"
    @pointerleave="hovering = false"
    @touchstart.passive="start = $event.touches.length === 1 ? $event.touches[0] : undefined"
    @touchend.passive="swipe"
  >
    <template v-for="film in films" :key="film.film">
      <img
        v-if="film.film === featured || !failed.has(film.film)"
        class="art"
        :class="{ active: film.film === current.film, wide: film.film === featured }"
        :src="film.film === featured ? '/assets/orbit.png' : '/api/vod/' + film.film + '/poster'"
        alt=""
        @error="failed.add(film.film)"
      />
    </template>
    <div class="eyebrow"><Clapperboard :size="17" />精选影片</div>
    <div class="caption">
      <Transition name="fade">
        <div :key="current.film">
          <h1 :title="current.name">{{ current.name }}</h1>
          <p>{{ metadata }}</p>
        </div>
      </Transition>
    </div>
    <div class="hero-actions">
      <a class="primary" :href="link(current.film)" target="_blank" rel="noopener">
        <Play fill="currentColor" :size="18" />{{ history[current.film]?.time ? '继续播放' : '立即播放' }}
      </a>
      <button @click="$emit('favorite', current.film)" :class="{ teal: saved }" :aria-pressed="saved">
        <Heart :size="18" :fill="saved ? 'currentColor' : 'none'" />{{ saved ? '已收藏' : '收藏' }}
      </button>
    </div>
    <div v-if="films.length > 1" class="controls">
      <button aria-label="上一部" @click="step(-1)"><ChevronLeft :size="18" /></button>
      <button
        v-for="film in films"
        :key="film.film"
        class="preview"
        :aria-current="film.film === current.film"
        :aria-label="'切换到' + film.name"
        :title="film.name"
        @pointermove="preview($event, film.film)"
        @pointerleave="cancelPreview"
        @pointerdown="cancelPreview"
        @click="selected = film.film"
      >
        <span class="cover">
          <img
            v-if="!failed.has(film.film)"
            :src="'/api/vod/' + film.film + '/poster'"
            alt=""
            @error="failed.add(film.film)"
          />
          <Clapperboard v-else :size="20" />
        </span>
        <span class="name">{{ film.name }}</span>
      </button>
      <button aria-label="下一部" @click="step(1)"><ChevronRight :size="18" /></button>
      <button :aria-label="paused ? '开始轮播' : '暂停轮播'" @click="paused = !paused">
        <component :is="paused ? Play : Pause" :size="14" fill="currentColor" />
      </button>
    </div>
  </section>
</template>

<style scoped>
.hero {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  align-items: start;
  justify-content: center;
  padding: 0 5%;
  height: clamp(300px, 26vw, 435px);
  border-radius: 18px;
  background: radial-gradient(ellipse at 78% 10%, #365b69, #101d2c 70%);
  touch-action: pan-y pinch-zoom;
}
.art,
.hero::after {
  position: absolute;
  inset: 0;
  z-index: -1;
}
.art {
  left: auto;
  width: 66%;
  height: 100%;
  object-fit: cover;
  object-position: center 35%;
  mask-image: linear-gradient(to right, transparent, black 45%);
  opacity: 0;
}
.art.active {
  opacity: 1;
}
.art.wide {
  width: 100%;
  object-position: center 46%;
  mask-image: none;
}
.hero::after {
  content: '';
  background:
    linear-gradient(90deg, #060b15ed, #060b1585 41%, transparent 72%),
    linear-gradient(0deg, #060b15df, transparent 52%);
}
.eyebrow,
.hero-actions,
.controls {
  display: flex;
  align-items: center;
  gap: 10px;
}
.eyebrow {
  color: var(--accent);
  letter-spacing: 2px;
  font-weight: 600;
}
.caption {
  display: grid;
  width: 50%;
  text-shadow: 0 2px 10px #0009;
}
.caption > div {
  grid-area: 1 / 1;
  min-width: 0;
}
@media (prefers-reduced-motion: no-preference) {
  .art {
    transition: opacity 0.38s ease;
  }
  .fade-leave-active {
    transition: opacity 0.12s ease;
  }
  .fade-enter-active {
    transition: opacity 0.26s ease 0.09s, transform 0.26s ease 0.09s;
  }
  .fade-enter-from,
  .fade-leave-to {
    opacity: 0;
  }
  .fade-enter-from {
    transform: translateY(8px);
  }
}
h1 {
  font-size: clamp(36px, 4vw, 64px);
  letter-spacing: 2px;
  margin: 10px 0 4px;
}
p {
  color: #dce3eb;
  font-size: 15px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hero-actions {
  gap: 13px;
  margin-top: 30px;
}
.hero-actions > * {
  font-size: 15px;
  background: #ffffff20;
  padding: 12px 24px;
  border-radius: 10px;
  backdrop-filter: blur(12px);
}
.hero-actions .primary {
  background: var(--accent);
  color: #0c211d;
  font-weight: 700;
}
.controls {
  position: absolute;
  right: 2%;
  bottom: 20px;
  gap: clamp(6px, 0.65vw, 11px);
}
.controls button {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  background: #080f1980;
}
.controls .preview {
  flex-direction: column;
  width: clamp(44px, 5.1vw, 82px);
  height: auto;
  gap: 6px;
  border-radius: 8px;
  background: none;
  font-size: 12px;
  color: #ffffffad;
  text-shadow: 0 1px 4px #000;
}
.cover {
  display: grid;
  place-items: center;
  width: 100%;
  aspect-ratio: 5 / 7;
  border-radius: 8px;
  overflow: hidden;
  background: #223040;
  opacity: 0.62;
  transition: opacity 0.2s, box-shadow 0.2s;
}
.cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  min-height: 0;
}
.name {
  width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.preview:hover .cover,
.preview:focus-visible .cover,
.preview[aria-current='true'] .cover {
  opacity: 1;
}
.preview[aria-current='true'] .cover {
  box-shadow: 0 0 0 2px var(--accent);
}
.preview[aria-current='true'] .name {
  color: #fff;
  font-weight: 600;
}
@media (max-width: 800px) {
  .controls {
    gap: 0;
    border-radius: 24px;
    background: #080f19a8;
    backdrop-filter: blur(12px);
  }
  .controls button {
    width: 38px;
    height: 38px;
    background: none;
  }
  .controls .preview {
    width: 24px;
    height: 38px;
  }
  .cover,
  .name {
    display: none;
  }
  .preview::before {
    content: '';
    width: 7px;
    height: 7px;
    border-radius: 5px;
    background: #ffffff90;
    transition: width 0.25s;
  }
  .preview[aria-current='true']::before {
    width: 21px;
    background: var(--accent);
  }
}
@media (max-width: 700px) {
  .hero {
    height: 256px;
    padding-bottom: 46px;
  }
  .hero::after {
    background:
      linear-gradient(90deg, #060b15eb, #060b1580 56%, #060b151f),
      linear-gradient(0deg, #060b1590, transparent 55%);
  }
  .art {
    width: 86%;
  }
  .art.wide {
    width: 100%;
    object-position: 64% center;
  }
  .caption {
    width: 100%;
  }
  h1 {
    font-size: clamp(25px, 7vw, 34px);
  }
  .hero-actions {
    margin-top: 20px;
  }
  .hero-actions > * {
    font-size: 13px;
    padding: 9px 13px;
  }
  p,
  .eyebrow {
    font-size: 12px;
  }
  .controls {
    bottom: 10px;
    right: 50%;
    transform: translateX(50%);
  }
}
@media (prefers-reduced-motion: reduce) {
  .cover,
  .preview::before {
    transition: none;
  }
}
</style>
