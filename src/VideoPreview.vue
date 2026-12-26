<script setup lang="ts">
import { ref, watch } from 'vue'
import Hls from 'hls.js'
import { position } from './vod-client'

const props = defineProps<{ path: string; time: number; enabled: boolean }>()
const frame = ref<HTMLCanvasElement>()
const visible = ref(false)
watch(
  () => [props.path, Math.floor(props.time), props.enabled] as const,
  ([path, time, enabled], _, cleanup) => {
    visible.value = false
    if (!enabled || !path) return
    let engine: Hls | undefined, v: HTMLVideoElement | undefined
    const dispose = () => {
      clearTimeout(timeout)
      engine?.destroy()
      engine = undefined
      if (v) {
        v.onloadedmetadata = v.onloadeddata = v.onseeked = v.onerror = null
        v.removeAttribute('src')
        v.load()
        v = undefined
      }
    }
    const timeout = setTimeout(dispose, 5000)
    const start = setTimeout(() => {
      const video = (v = document.createElement('video'))
      video.muted = true
      video.playsInline = true
      video.preload = 'auto'
      const capture = () => {
        if (!frame.value || !video.videoWidth || video.seeking || Math.abs(video.currentTime - time) > 2)
          return
        const ctx = frame.value.getContext('2d')
        if (ctx) {
          ctx.drawImage(video, 0, 0, 240, 135)
          visible.value = true
        }
        dispose()
      }
      video.onerror = dispose
      video.onloadedmetadata = () => {
        if (Number.isFinite(video.duration))
          video.currentTime = Math.min(Math.max(0, video.duration - 0.2), time)
      }
      video.onloadeddata = capture
      video.onseeked = capture
      if (path.endsWith('.m3u8') && Hls.isSupported()) {
        engine = new Hls({
          startPosition: time,
          maxBufferLength: 1,
          maxMaxBufferLength: 2,
          backBufferLength: 0,
          maxBufferSize: 2 * 1024 * 1024,
          startLevel: 0,
          enableWorker: false,
        })
        engine.on(Hls.Events.ERROR, (_, e) => {
          if (e.fatal) dispose()
        })
        engine.loadSource(path)
        engine.attachMedia(video)
      } else video.src = path
    }, 350)
    cleanup(() => {
      clearTimeout(start)
      dispose()
    })
  },
  { immediate: true },
)
</script>
<template>
  <div class="preview">
    <canvas ref="frame" v-show="visible" width="240" height="135"></canvas>{{ position(time) }}
  </div>
</template>
<style scoped>
.preview {
  position: absolute;
  bottom: 30px;
  transform: translateX(-50%);
  pointer-events: none;
  border: 1px solid #ffffff42;
  background: #0c1019f0;
  padding: 4px 7px;
  border-radius: 8px;
  color: white;
  font-size: 12px;
  box-shadow: 0 3px 18px #0008;
  text-align: center;
}
canvas {
  display: block;
  width: 124px;
  border-radius: 5px;
  margin: 0 -3px 3px;
}
</style>
