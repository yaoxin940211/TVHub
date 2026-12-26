<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { Download, Smartphone, X, LoaderCircle, CheckCircle2 } from '@lucide/vue'
import type { Detail, Part } from './shared/vod'
import type { PhoneDownload } from './shared/phone'
import { size } from './transfer-client'

const props = defineProps<{ film: Detail; part: Part; line: string }>()
const dialog = ref<HTMLDialogElement>()
const request = ref<{ film: string; path: string; title: string; line: string }>()
const ticket = ref<PhoneDownload>()
const problem = ref('')
const saving = ref(false)
const api = '/api/phone-downloads'
let controller: AbortController | undefined
let timer = 0
const description = computed(() => {
  const info = ticket.value
  if (!info) return '正在检查现有文件'
  if (info.state === 'merging') return '正在合并并校验 MP4'
  if (info.state === 'preparing')
    return info.total
      ? '已下载 ' + info.done + ' / ' + info.total + ' 个分片 · ' + size(info.bytes)
      : '正在读取视频清单'
  if (info.mode === 'saved') return '服务器已有此视频，可直接保存'
  if (info.mode === 'direct') return 'MP4 视频，可直接保存'
  return 'MP4 已准备好 · ' + size(info.bytes)
})
function cancel(token: string) {
  void fetch(api + '/' + token + '/cancel', {
    method: 'POST',
    headers: { 'X-TVHub': '1' },
    keepalive: true,
  }).catch(() => {})
}
function close() {
  clearTimeout(timer)
  controller?.abort()
  if (ticket.value && !saving.value) cancel(ticket.value.token)
  ticket.value = undefined
  saving.value = false
  problem.value = ''
}
async function prepare() {
  close()
  const { film, path } = request.value!
  const signal = (controller = new AbortController()).signal
  async function poll() {
    const current = new AbortController()
    const abort = () => current.abort()
    const timeout = window.setTimeout(abort, 20000)
    signal.addEventListener('abort', abort, { once: true })
    try {
      const token = ticket.value?.token
      const response = await fetch(token ? api + '/' + token : api, {
        signal: current.signal,
        ...(token
          ? {}
          : {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-TVHub': '1' },
              body: JSON.stringify({ film, path }),
            }),
      })
      const data = await response.json()
      if (signal.aborted) return
      if (!response.ok || data.state === 'failed') {
        if (data.token) cancel(data.token)
        ticket.value = undefined
        problem.value = data.error || '准备失败，请更换线路'
        return
      }
      ticket.value = data
      if (data.state !== 'ready') timer = window.setTimeout(poll, 1100)
    } catch {
      if (!signal.aborted) problem.value = '暂时无法连接服务器，请检查家庭 Wi-Fi 后重试'
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
    }
  }
  await poll()
}
function open() {
  request.value = {
    film: props.film.film,
    path: props.part.path,
    title: props.film.name + ' · ' + props.part.label,
    line: props.line,
  }
  dialog.value?.showModal()
  void prepare()
}
onBeforeUnmount(close)
</script>

<template>
  <button class="phone-download" @click="open"><Smartphone :size="16" />下载到手机</button>
  <dialog ref="dialog" aria-label="下载到手机" @close="close" @click.self="dialog?.close()">
    <div class="sheet">
      <div class="row">
        <h2><Smartphone class="teal" :size="20" />下载到手机</h2>
        <button class="close" aria-label="关闭手机下载" @click="dialog?.close()"><X :size="20" /></button>
      </div>
      <strong>{{ request?.title }}</strong>
      <p class="sub">{{ request?.line }}</p>
      <p v-if="problem" class="alert" role="alert">{{ problem }}</p>
      <template v-else>
        <p class="step" role="status">
          <CheckCircle2 v-if="ticket?.state === 'ready'" :size="17" />
          <LoaderCircle v-else class="spin" :size="17" />
          {{ description }}
        </p>
        <progress
          v-if="ticket?.state === 'preparing' && ticket.total"
          :value="ticket.done"
          :max="ticket.total"
        />
      </template>
      <button v-if="problem" class="primary" @click="prepare">重试</button>
      <a
        v-else-if="ticket?.state === 'ready'"
        class="primary"
        :href="api + '/' + ticket.token + '/file'"
        :download="ticket.name"
        @click="saving = true"
      >
        <Download :size="17" />{{ saving ? '再次保存 MP4' : '保存 MP4' }}
      </a>
      <button v-else class="dismiss" @click="dialog?.close()">取消准备</button>
      <p class="guide-text">
        请保持连接，等浏览器下载完成后再离开家庭
        Wi-Fi。可在手机的“文件”或“下载”中离线观看。若浏览器打开播放器，请从分享菜单选择“存储到文件”。
      </p>
    </div>
  </dialog>
</template>

<style scoped>
.phone-download {
  color: var(--accent);
  background: var(--soft);
  border-radius: 9px;
  padding: 0 12px;
  white-space: nowrap;
  font-weight: 600;
  min-height: 40px;
}
.phone-download:hover {
  background: #20483f;
}
dialog {
  width: min(390px, 92vw);
  padding: 0;
  background: var(--panel);
  color: inherit;
  border: 1px solid var(--border);
  border-radius: 18px;
}
dialog::backdrop {
  background: #04080ccc;
}
.sheet {
  white-space: normal;
  padding: 22px;
  text-align: left;
  font-size: 14px;
  color: #f3f6fa;
  overflow-wrap: anywhere;
}
h2 {
  font-size: 17px;
  margin: 0;
}
.row {
  margin-bottom: 20px;
}
.close {
  width: 40px;
  height: 40px;
  color: var(--muted);
  margin: -6px -8px -6px 0;
}
strong {
  font-size: 16px;
}
.sub,
.guide-text {
  color: #a9b2c1;
  font-size: 13px;
  line-height: 1.7;
  margin: 6px 0 0;
}
.guide-text {
  margin-top: 16px;
}
.step {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 20px 0 8px;
  color: var(--accent);
}
.primary,
.dismiss {
  display: flex;
  width: 100%;
  min-height: 44px;
  margin-top: 18px;
  border-radius: 10px;
  font-weight: 600;
}
.primary,
.primary:hover {
  background: var(--accent);
  color: #08261f;
}
.dismiss {
  border: 1px solid #414c5c;
}
progress {
  width: 100%;
  height: 6px;
  accent-color: var(--accent);
}
</style>
