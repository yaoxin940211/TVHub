<script setup lang="ts">
import { ref } from 'vue'
import { X } from '@lucide/vue'
import { position } from './vod-client'
import { validSkip, type SkipSettings } from './playback/episode-skip'
import type { BufferSettings } from './vod-buffer'

const props = defineProps<{
  video?: HTMLVideoElement
  series?: string
  skip: SkipSettings
  buffer: BufferSettings
}>()
const emit = defineEmits<{ apply: [buffer: BufferSettings, skip: SkipSettings] }>()
const dialog = ref<HTMLDialogElement>()
const buffer = ref({ ...props.buffer })
const fields = [
  { key: 'intro', label: '片头', mark: '片头结束', seconds: 90 },
  { key: 'outro', label: '片尾', mark: '片尾开始', seconds: 120 },
] as const
const enabled = ref({ intro: false, outro: false })
const seconds = ref({ intro: 0, outro: 0 })
const time = ref(0)
const duration = ref(0)
const error = ref('')
let resume: HTMLVideoElement | undefined

function open() {
  const v = props.video
  resume = v && !v.paused ? v : undefined
  resume?.pause()
  time.value = Math.floor(v?.currentTime || 0)
  duration.value = v && Number.isFinite(v.duration) ? v.duration : 0
  buffer.value = { ...props.buffer }
  for (const field of fields) {
    enabled.value[field.key] = !!props.skip[field.key]
    seconds.value[field.key] = props.skip[field.key] || field.seconds
  }
  error.value = ''
  dialog.value?.showModal()
}
defineExpose({ open })
function close() {
  if (resume && resume === props.video) void resume.play().catch(() => {})
  resume = undefined
}
function mark(key: keyof SkipSettings) {
  const value = key === 'intro' ? time.value : Math.round(duration.value - time.value)
  if (value <= 0 || value >= duration.value / 2) {
    error.value = key === 'intro' ? '请先拖到正片开始的位置。' : '请先拖到片尾开始的位置。'
    return
  }
  enabled.value[key] = true
  seconds.value[key] = value
  error.value = ''
}
function apply() {
  const skip = {
    intro: enabled.value.intro ? seconds.value.intro : 0,
    outro: enabled.value.outro ? seconds.value.outro : 0,
  }
  if (props.series && (skip.intro || skip.outro) && !validSkip(skip, duration.value)) {
    error.value = duration.value ? '片头和片尾合计须短于本集时长。' : '读取到本集时长后才能设置跳过。'
    return
  }
  emit('apply', buffer.value, skip)
  dialog.value?.close()
}
</script>
<template>
  <dialog ref="dialog" aria-label="播放设置" @close="close">
    <form @submit.prevent="apply" @input="error = ''">
      <div class="heading">
        <h2>播放设置</h2>
        <button type="button" aria-label="关闭播放设置" @click="dialog?.close()"><X :size="20" /></button>
        <p v-if="series">
          仅对《{{ series }}》生效<span v-if="duration"> · 当前 {{ position(time) }}</span>
        </p>
      </div>
      <div v-if="series" class="ends">
        <div v-for="field in fields" :key="field.key" class="field">
          <div class="row">
            <label> <input type="checkbox" v-model="enabled[field.key]" />跳过{{ field.label }} </label>
            <label>
              <input
                type="number"
                :aria-label="field.label + '秒数'"
                v-model.number="seconds[field.key]"
                :disabled="!enabled[field.key]"
                min="1"
                required
              />秒
            </label>
          </div>
          <button type="button" class="mark" :disabled="!duration" @click="mark(field.key)">
            将当前位置设为{{ field.mark }}
          </button>
        </div>
        <p class="alert" role="alert" v-if="error">{{ error }}</p>
      </div>
      <div class="field buffering">
        <label class="row"
          >缓冲模式
          <select v-model="buffer.mode">
            <option value="fast">极速启动</option>
            <option value="auto">智能缓冲</option>
            <option value="large">大缓冲防卡顿</option>
            <option value="custom">自定义</option>
          </select>
        </label>
        <label class="row" v-if="buffer.mode === 'custom'"
          >目标秒数
          <input type="number" min="15" max="240" v-model.number="buffer.seconds" required />
        </label>
        <p>适用于网页 HLS 播放。缓冲目标随倍速调整，实际长度受可用带宽和内存影响。</p>
      </div>
      <button class="primary">{{ series ? '保存并应用到本剧' : '完成' }}</button>
    </form>
  </dialog>
</template>
<style scoped>
dialog {
  background: var(--panel);
  color: inherit;
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 14px 22px 22px;
  width: min(380px, 92%);
  max-height: 92dvh;
  overscroll-behavior: contain;
  container-type: inline-size;
}
dialog::backdrop {
  background: #0009;
}
.heading {
  display: grid;
  grid-template-columns: 1fr auto;
  align-items: center;
}
.heading p {
  grid-column: 1/-1;
}
.heading button {
  width: 44px;
  height: 44px;
  margin-right: -10px;
}
p {
  color: #acb4bf;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.field {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
label {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 42px;
}
input[type='checkbox'] {
  accent-color: var(--accent);
  width: 18px;
  height: 18px;
  margin: 0;
}
input[type='number'] {
  width: 88px;
  padding: 7px 9px;
  font-size: 16px;
  font-variant-numeric: tabular-nums;
}
input:disabled {
  opacity: 0.5;
}
.mark {
  color: var(--accent);
  font-size: 13px;
  min-height: 34px;
}
.alert {
  color: #ffac9b;
  grid-column: 1/-1;
}
.field p,
.field label + label.row {
  margin-top: 10px;
}
.primary {
  width: 100%;
  margin-top: 18px;
  padding: 11px;
  background: var(--accent);
  color: #10251f;
  border-radius: 8px;
  font-weight: 600;
}
@media (pointer: coarse) {
  .mark {
    min-height: 44px;
  }
}
@media (max-height: 580px) and (orientation: landscape) {
  dialog {
    width: min(660px, 96vw);
    padding-block: 6px 12px;
  }
}
/* The native dialog lives in the top layer, outside the rotated video stage. */
.cinema:has(.player.rotated) dialog {
  inset: 50% auto auto 50%;
  margin: 0;
  transform: translate(-50%, -50%) rotate(90deg);
  width: min(660px, 96dvh);
  max-width: none;
  max-height: 94dvw;
  padding-block: 6px 12px;
}
@container (min-width: 480px) {
  .heading {
    grid-template-columns: auto 1fr auto;
    gap: 16px;
  }
  .heading button {
    grid-column: 3;
    grid-row: 1;
  }
  .heading p {
    grid-column: 2;
    grid-row: 1;
  }
  .ends,
  .buffering {
    display: grid;
    grid-template-columns: 1fr 1fr;
    column-gap: 24px;
  }
  .field {
    margin-top: 4px;
    padding-top: 6px;
  }
  .buffering p {
    grid-column: 1/-1;
    margin-top: 4px;
  }
  .buffering label + label.row {
    margin-top: 0;
  }
  .primary {
    margin-top: 10px;
  }
}
</style>
