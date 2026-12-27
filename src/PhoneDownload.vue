<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { Check, CheckCircle2, Clock3, Download, LoaderCircle, Smartphone, X } from '@lucide/vue'
import { phoneLimit, type PhoneEntry } from './shared/phone'
import { browserKey, createPhoneClient, PhoneDownloadError, type PhoneSelection } from './phone-client'
import { size } from './transfer-client'

const api = '/api/phone-downloads'
const dialog = ref<HTMLDialogElement>()
const source = shallowRef<PhoneSelection>()
const choosing = ref(false)
const selected = ref<string[]>([])
const entries = shallowRef<PhoneEntry[]>([])
const saving = ref(new Set<string>())
const busy = ref(false)
const problem = ref('')
const offline = ref(false)
const ready = computed(() => entries.value.filter((j) => j.state === 'ready').length)
const pending = computed(() => entries.value.some((j) => j.state !== 'failed' && j.state !== 'ready'))
const retention = computed(() => entries.value.find((j) => j.retentionHours)?.retentionHours)
function timeLeft(minutes: number) {
  if (minutes < 60) return minutes + ' 分钟'
  const rest = minutes % 60
  return Math.floor(minutes / 60) + ' 小时' + (rest ? ' ' + rest + ' 分钟' : '')
}
const episodes = computed(() => source.value?.line.episodes || [])
const existing = computed(
  () =>
    new Set(entries.value.filter((j) => j.film === source.value?.film.film).map((j) => '/media/' + j.part)),
)
const available = computed(() => episodes.value.filter((p) => !existing.value.has(p.path)).map((p) => p.path))
const remaining = computed(() => Math.max(0, phoneLimit - entries.value.length))
const chosen = computed(() => available.value.filter((path) => selected.value.includes(path)))
const allSelected = computed(() => chosen.value.length === Math.min(available.value.length, remaining.value))
const multiple = computed(() => episodes.value.length > 1)
let timer = 0,
  version = 0

function description(job: PhoneEntry) {
  if (job.transferring) return '正在传输，请在浏览器中查看下载进度'
  if (job.state === 'failed') return job.error || '准备失败，请重试'
  if (job.state === 'queued') return job.waitingForSpace ? '排队中 · 等待临时空间' : '排队中'
  if (job.state === 'merging') return job.mode === 'mp4' ? '正在校验 MP4' : '正在合并并校验 MP4'
  if (job.state === 'preparing' && job.mode === 'mp4')
    return job.bytes ? '服务器已下载 ' + size(job.bytes) : '服务器正在下载 MP4'
  if (job.state === 'preparing')
    return job.total
      ? '服务器已下载 ' + job.done + ' / ' + job.total + ' 个分片 · ' + size(job.bytes)
      : '正在读取视频清单'
  if (job.mode === 'saved') return '服务器已有此视频，可直接保存'
  if (job.mode === 'direct') return 'MP4 视频，可直接保存'
  return 'MP4 已准备好 · ' + size(job.bytes)
}

async function refresh() {
  clearTimeout(timer)
  if (document.hidden || busy.value) return
  const current = ++version
  try {
    const key = browserKey(false)
    if (!key) {
      entries.value = []
      return
    }
    const list = await createPhoneClient(api, key).list()
    if (current !== version) return
    entries.value = list
    offline.value = false
  } catch {
    if (current === version) offline.value = true
  } finally {
    if (current === version && (entries.value.length || dialog.value?.open || offline.value)) {
      const delay = dialog.value?.open ? (pending.value ? 1300 : 10000) : 60000
      timer = window.setTimeout(refresh, delay)
    }
  }
}

async function change(action: (client: ReturnType<typeof createPhoneClient>) => Promise<void>) {
  if (busy.value) return
  busy.value = true
  problem.value = ''
  version++
  clearTimeout(timer)
  try {
    await action(createPhoneClient(api, browserKey()!))
    offline.value = false
  } catch (error) {
    problem.value = error instanceof PhoneDownloadError ? error.message : '操作失败，请检查家庭 Wi-Fi 后重试'
  } finally {
    busy.value = false
    void refresh()
  }
}
function add(film: string, paths: string[]) {
  void change(async (client) => {
    const added = await client.add(film, paths)
    entries.value = [
      ...entries.value.filter((j) => j.film !== film || !paths.includes('/media/' + j.part)),
      ...added,
    ]
    choosing.value = false
  })
}
function remove(job: PhoneEntry) {
  void change(async (client) => {
    await client.cancel(job.token)
    entries.value = entries.value.filter((j) => j.token !== job.token)
    saving.value.delete(job.token)
    if (!entries.value.length) dialog.value?.close()
  })
}
function open(item?: PhoneSelection) {
  problem.value = ''
  source.value = item
  choosing.value = multiple.value
  selected.value = item ? [item.part.path] : []
  dialog.value?.showModal()
  if (item && !multiple.value && !existing.value.has(item.part.path)) add(item.film.film, [item.part.path])
  else void refresh()
}
function toggle(path: string) {
  selected.value = chosen.value.includes(path)
    ? chosen.value.filter((p) => p !== path)
    : [...chosen.value, path]
}
function close() {
  if (dialog.value?.open) return
  clearTimeout(timer)
  if (entries.value.length) timer = window.setTimeout(refresh, 60000)
}

defineExpose({ open })
onMounted(() => {
  document.addEventListener('visibilitychange', refresh)
  window.addEventListener('pageshow', refresh)
  void refresh()
})
onBeforeUnmount(() => {
  version++
  clearTimeout(timer)
  document.removeEventListener('visibilitychange', refresh)
  window.removeEventListener('pageshow', refresh)
})
</script>

<template>
  <button class="center" aria-label="手机下载中心" title="手机下载中心" @click="open()">
    <Download :size="19" /><span>手机下载</span><b v-if="entries.length">{{ entries.length }}</b>
  </button>
  <Teleport to="body">
    <dialog ref="dialog" aria-label="手机下载中心" @close="close" @click.self="dialog?.close()">
      <div class="sheet">
        <div class="row">
          <h2><Smartphone class="teal" :size="20" />手机下载中心</h2>
          <button class="close" aria-label="关闭手机下载" @click="dialog?.close()"><X :size="20" /></button>
        </div>
        <div v-if="multiple" class="tabs">
          <button :aria-pressed="choosing" @click="choosing = true">选择分集</button>
          <button :aria-pressed="!choosing" @click="choosing = false">全部任务 · {{ entries.length }}</button>
        </div>
        <p v-if="problem" role="alert" class="alert">{{ problem }}</p>
        <p v-if="offline" class="alert" role="alert">
          暂时无法连接服务器 <button @click="refresh">刷新</button>
        </p>
        <section v-if="choosing && source">
          <strong>{{ source.film.name }}</strong>
          <div class="row sub">
            <span>{{ source.line.name }} · 共 {{ episodes.length }} 集</span>
            <button
              v-if="available.length && remaining"
              class="teal"
              @click="selected = allSelected ? [] : available.slice(0, remaining)"
            >
              {{
                allSelected ? '清空选择' : available.length > remaining ? '选前 ' + remaining + ' 集' : '全选'
              }}
            </button>
          </div>
          <div class="parts">
            <button
              v-for="p in episodes"
              :key="p.path"
              :disabled="existing.has(p.path) || (chosen.length >= remaining && !chosen.includes(p.path))"
              :aria-pressed="chosen.includes(p.path)"
              @click="toggle(p.path)"
            >
              <Check v-if="chosen.includes(p.path)" :size="15" />{{ p.label
              }}<span v-if="existing.has(p.path)">已加入</span>
            </button>
          </div>
          <p class="hint">最多同时准备 2 集，其余排队。还可添加 {{ remaining }} 集。</p>
          <button
            v-if="available.length && remaining"
            class="primary submit"
            :disabled="busy || !chosen.length || chosen.length > remaining"
            @click="add(source.film.film, chosen)"
          >
            {{ busy ? '正在添加…' : '加入下载中心 · ' + chosen.length + ' 集' }}
          </button>
          <button v-else class="primary submit" @click="choosing = false">查看全部任务</button>
        </section>
        <template v-else>
          <div v-if="entries.length" class="summary row">
            <span>共 {{ entries.length }} 项 · {{ ready }} 项可保存</span>
            <button @click="refresh" :disabled="busy">刷新</button>
          </div>
          <ul v-if="entries.length" class="jobs">
            <li v-for="job in entries" :key="job.token">
              <strong>{{ job.title }}</strong>
              <p class="sub">
                {{ job.line
                }}<template v-if="job.minutesLeft"> · 约 {{ timeLeft(job.minutesLeft) }}后过期</template>
              </p>
              <p
                role="status"
                class="step"
                :class="{ failed: job.state === 'failed', waiting: job.state === 'queued' }"
              >
                <CheckCircle2 v-if="job.state === 'ready'" :size="16" />
                <Clock3 v-else-if="job.state === 'queued'" :size="16" />
                <LoaderCircle v-else-if="job.state !== 'failed'" class="spin" :size="16" />
                {{ description(job) }}
              </p>
              <progress v-if="job.state === 'preparing' && job.total" :value="job.done" :max="job.total" />
              <div class="actions">
                <a
                  v-if="job.state === 'ready'"
                  class="primary"
                  :href="api + '/' + job.token + '/file'"
                  :download="job.name"
                  @click="saving.add(job.token)"
                >
                  <Download :size="16" />{{ saving.has(job.token) ? '再次保存 MP4' : '保存 MP4' }}
                </a>
                <button
                  v-if="job.state === 'failed'"
                  class="primary"
                  :disabled="busy"
                  @click="add(job.film, ['/media/' + job.part])"
                >
                  重试
                </button>
                <button class="dismiss" :disabled="busy || job.transferring" @click="remove(job)">
                  {{
                    job.state === 'ready' || job.state === 'failed'
                      ? '移除'
                      : job.state === 'queued'
                        ? '取消排队'
                        : '取消准备'
                  }}
                </button>
              </div>
            </li>
          </ul>
          <p v-else-if="busy" class="empty">正在检查现有文件…</p>
          <p v-else-if="!offline" class="empty">暂无任务。请在播放页点“下载到手机”。</p>
          <button
            v-if="problem && source && !multiple && !existing.has(source.part.path)"
            class="primary submit"
            :disabled="busy"
            @click="add(source.film.film, [source.part.path])"
          >
            重试
          </button>
          <p v-if="entries.some((j) => j.waitingForSpace)" class="hint highlight">
            服务器磁盘空间不足。可先保存已就绪的视频，等浏览器下载完成后移除。空间恢复后会自动继续。
          </p>
          <p v-if="pending" class="hint">
            关掉网页后，电脑会继续下载。请保持电脑开机并运行 TVHub。回来后点顶部下载图标查看进度。
          </p>
          <p v-if="ready" class="hint">
            逐集点“保存 MP4”，等浏览器下载完成后再移除任务或离开家庭
            Wi-Fi。若打开播放器，请从分享菜单选择“存储到文件”。
          </p>
          <p v-if="retention" class="hint">
            每集准备好后保留 {{ retention }} 小时。到期时如有设备正在播放或保存，会等结束后再清理。
          </p>
        </template>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.center {
  position: relative;
  min-width: 32px;
  min-height: 40px;
}
.center b {
  position: absolute;
  right: -7px;
  top: 0;
  background: var(--accent);
  color: #07261f;
  border-radius: 12px;
  padding: 1px 5px;
  font-size: 11px;
}
@media (max-width: 1400px) {
  .center span {
    display: none;
  }
}
@media (max-width: 380px) {
  .center {
    min-width: 26px;
  }
}
dialog {
  padding: 0;
  width: min(460px, 94vw);
  max-height: 92dvh;
  border: 1px solid var(--border);
  border-radius: 18px;
  background: var(--panel);
  color: inherit;
}
dialog::backdrop {
  background: #04080ccc;
}
.sheet {
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: 88dvh;
  overflow: auto;
  overflow-wrap: anywhere;
}
h2 {
  font-size: 17px;
}
.close {
  width: 40px;
  height: 40px;
  margin: -6px -8px -6px 0;
  color: var(--muted);
}
strong {
  font-size: 16px;
}
.tabs {
  display: flex;
  gap: 4px;
  padding: 4px;
  background: #0c1016;
  border-radius: 12px;
}
.tabs button {
  flex: 1;
  min-height: 40px;
  border-radius: 8px;
  color: #a9b2c1;
}
button[aria-pressed='true'] {
  color: var(--accent);
  background: var(--soft);
  border-color: #258871;
}
.parts {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
  gap: 8px;
  margin: 10px 0 16px;
  max-height: 36dvh;
  overflow: auto;
}
.parts button,
.dismiss {
  border: 1px solid #414c5c;
  border-radius: 9px;
  min-height: 44px;
  padding: 7px;
  overflow-wrap: anywhere;
}
.parts button {
  flex-wrap: wrap;
  gap: 4px;
}
.parts span {
  font-size: 11px;
}
.summary,
.sub,
.hint {
  font-size: 13px;
  color: #adb7c6;
  line-height: 1.6;
}
.summary button,
.sub button {
  min-height: 36px;
  color: var(--accent);
  white-space: nowrap;
}
.jobs {
  margin: 0;
  padding: 0;
  list-style: none;
  overflow: auto;
  min-height: 140px;
  overscroll-behavior: contain;
}
li {
  padding: 14px 0;
  border-top: 1px solid var(--border);
}
li:last-child {
  padding-bottom: 0;
}
.step {
  display: flex;
  gap: 7px;
  align-items: center;
  color: var(--accent);
  font-size: 13px;
  margin: 10px 0;
}
.failed {
  color: #ffab9e;
}
.waiting,
.highlight {
  color: #f3c682;
}
progress {
  width: 100%;
  height: 6px;
  accent-color: var(--accent);
  display: block;
  margin-bottom: 12px;
}
.actions {
  gap: 10px;
}
.primary {
  min-height: 44px;
  flex: 1;
  border-radius: 9px;
  background: var(--accent);
  color: #08261f;
  font-weight: 600;
}
.submit {
  width: 100%;
  margin-top: 16px;
}
.dismiss {
  width: 100%;
}
.primary + .dismiss {
  width: auto;
  padding: 0 16px;
}
.empty {
  padding: 28px 0;
  color: var(--muted);
  text-align: center;
}
</style>
