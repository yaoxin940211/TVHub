<script setup lang="ts">
import { computed, ref, shallowRef, defineAsyncComponent } from 'vue'
import { Download, ListVideo, X, Check } from '@lucide/vue'
import { transfers } from './transfer-client'
const DownloadQueue = defineAsyncComponent(() => import('./DownloadQueue.vue'))
import type { Detail, Source, Part } from './vod-client'

const props = defineProps<{ film?: Detail; line?: Source; part?: Part }>()
const local = ['127.0.0.1', 'localhost'].includes(location.hostname)
const modal = ref<HTMLDialogElement>()
const selected = ref<string[]>([])
const source = shallowRef<Source>()
const busy = ref(false),
  error = ref(''),
  following = ref(false)
const choosing = ref(false),
  opened = ref(false)
const all = computed(() => source.value?.episodes.map((e) => e.path) || [])
async function submit() {
  busy.value = true
  error.value = ''
  try {
    await transfers({
      action: following.value ? 'follow' : 'add',
      film: props.film?.film,
      paths: selected.value,
    })
    choosing.value = false
  } catch (e: any) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}
function open() {
  source.value = props.line
  selected.value = props.part ? [props.part.path] : []
  choosing.value = !!source.value
  following.value = false
  error.value = ''
  opened.value = true
  modal.value?.showModal()
}
</script>
<template>
  <a v-if="local && !film" class="download-open" href="/vod?downloads=1"><ListVideo :size="17" />下载管理</a>
  <button v-else-if="local" class="download-open" @click="open"><Download :size="16" />下载视频</button>
  <dialog ref="modal" aria-label="下载管理" @close="opened = false">
    <div class="row head">
      <h2><Download :size="19" />下载管理</h2>
      <button aria-label="关闭下载管理" @click="modal?.close()"><X :size="20" /></button>
    </div>
    <div class="switch row" v-if="source">
      <button :class="{ active: choosing }" @click="choosing = true">选择分集</button>
      <button :class="{ active: !choosing }" @click="choosing = false">下载队列</button>
    </div>
    <p v-if="error && choosing" class="alert">{{ error }}</p>
    <section v-if="choosing && source" class="choose">
      <h3>{{ film?.name }}</h3>
      <div class="row sub">
        <span>{{ source.name }} · 共 {{ all.length }} 集</span>
        <button v-if="all.length > 1" @click="selected = selected.length === all.length ? [] : [...all]">
          {{ selected.length === all.length ? '取消全选' : '全选' }}
        </button>
      </div>
      <div class="parts">
        <button
          v-for="ep in source.episodes"
          :key="ep.path"
          :aria-pressed="selected.includes(ep.path)"
          @click="
            selected = selected.includes(ep.path)
              ? selected.filter((p) => p !== ep.path)
              : [...selected, ep.path]
          "
        >
          <Check v-if="selected.includes(ep.path)" :size="15" />{{ ep.label }}
        </button>
      </div>
      <p class="sub">仅下载你有权保存的未加密视频。每集单独保存为 MP4，重复任务会自动跳过。</p>
      <label v-if="source.provider && (all.length > 1 || film?.category === '电视剧')" class="follow"
        ><input v-model="following" type="checkbox" />自动追剧，继续下载这条线路后续更新的集数</label
      >
      <button class="submit" :disabled="busy || !selected.length || selected.length > 500" @click="submit">
        <Download :size="17" />{{
          selected.length > 500 ? '每批最多 500 集' : '开始下载 · 已选 ' + selected.length + ' 集'
        }}
      </button>
    </section>
    <DownloadQueue v-else-if="opened" />
  </dialog>
</template>
<style scoped>
.download-open {
  font-size: 14px;
  font-weight: 500;
  color: var(--accent);
  white-space: nowrap;
}
dialog {
  width: min(94vw, 780px);
  max-height: 90dvh;
  padding: 22px;
  border-radius: 16px;
  border: 1px solid #353e49;
  background: var(--panel);
  color: #eef2f7;
  box-shadow: 0 28px 95px #0009;
}
dialog::backdrop {
  background: #03060bd1;
}
.head svg,
.choose .sub button {
  color: var(--accent);
}
.switch {
  margin-top: 18px;
  gap: 0;
  background: #0c1016;
  border-radius: 9px;
  padding: 4px;
}
.switch button {
  flex: 1;
  border-radius: 7px;
  color: #a5afbb;
  padding: 8px;
}
.switch .active {
  color: var(--accent);
  background: var(--soft);
}
h3 {
  margin: 20px 0 6px;
  font-size: 17px;
}
.parts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(96px, 1fr));
  gap: 8px;
  overflow: auto;
  max-height: 34dvh;
  margin: 14px 0 18px;
}
.parts button {
  border: 1px solid var(--border);
  background: #222831;
  border-radius: 8px;
  padding: 10px 6px;
  overflow-wrap: anywhere;
}
.parts button[aria-pressed='true'] {
  border-color: #258871;
  background: #143c34;
  color: var(--accent);
}
.submit {
  background: var(--accent);
  color: #0c211d;
  font-weight: 700;
  border-radius: 9px;
  padding: 12px;
  width: 100%;
  margin-top: 14px;
}
.follow {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-top: 12px;
  accent-color: var(--accent);
  font-size: 13px;
}
@media (max-width: 480px) {
  dialog {
    padding: 16px;
  }
  .download-open {
    gap: 4px;
    font-size: 13px;
  }
}
</style>
