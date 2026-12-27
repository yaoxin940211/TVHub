<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue'
import {
  RefreshCw,
  Plus,
  Trash2,
  Activity,
  LogOut,
  KeyRound,
  X,
  Radio,
  ShieldCheck,
  HardDrive,
  Smartphone,
  ArrowUpCircle,
  Download,
  Upload,
  ExternalLink,
} from '@lucide/vue'
import { state, channels, refresh, time, good, available, full } from './client'
import Clients from './Clients.vue'
import { labelQuality } from './quality'
import { useUpdates } from './use-updates'
import type { AdminOverview, Source, Store } from './shared/admin'
import { defaultPhoneHours, maxPhoneHours, validPhoneHours } from './shared/phone'
const CatalogRules = defineAsyncComponent(() => import('./CatalogRules.vue'))
const Monitor = defineAsyncComponent(() => import('./Monitor.vue'))
const Egress = defineAsyncComponent(() => import('./Egress.vue'))
const SourceTransfer = defineAsyncComponent(() => import('./SourceTransfer.vue'))
const transfer = ref<'import' | 'export'>()
function finishTransfer(message: string) {
  transfer.value = undefined
  importResult.value = message
  storeId.value = undefined
  void load()
}
const clientSettings = ref({ users: [] as { id: string; name: string }[], lan: [] as string[], port: 3000 })
const stores = ref<Store[]>([])
const sources = ref<Source[]>([]),
  logged = ref(false),
  loading = ref(true),
  error = ref(''),
  dialog = ref(''),
  busy = ref(false)
const username = ref('admin'),
  password = ref(''),
  current = ref(''),
  title = ref(''),
  address = ref(''),
  kind = ref('list')
const importResult = ref('')
const guides = ref<{ source: number; address: string }[]>([])
function suggest(s: Source, url: string) {
  open('添加节目单')
  kind.value = 'epg'
  title.value = s.title.slice(0, 72) + ' · 节目单'
  address.value = url
}
const filter = ref(''),
  category = ref('全部'),
  page = ref(1),
  view = ref(location.hash === '#egress' ? '出口监控' : location.hash === '#runtime' ? '运行状态' : '直播源')
const single = computed(
  () => new Set(channels.value.filter((c) => c.lines.filter(good).length === 1).map((c) => c.name)),
)
const unavailable = computed(() => new Set(channels.value.filter((c) => !available(c)).map((c) => c.name)))
const rows = computed(() =>
  state.value.rows.filter(
    (l) =>
      (category.value === '全部' ||
        (good(l) ? '可用' : l.checked ? '失败' : '待检测') === category.value ||
        (category.value === '隔离中' && l.isolated) ||
        (category.value === '缺节目单' && !l.program) ||
        (category.value === '仅一条可用' && good(l) && single.value.has(l.name)) ||
        (category.value === '暂无可用' && unavailable.value.has(l.name))) &&
      full(l.name).toLowerCase().includes(filter.value.toLowerCase()),
  ),
)
const count = computed(() => Math.max(1, Math.ceil(rows.value.length / 20)))
const keyword = ref('')
const collected = ref('')
const isStore = computed(() => view.value === '多仓订阅')
const isVod = computed(() => view.value === '点播源')
const storeId = ref<number>()
const selectedStore = computed(() => stores.value.find((s) => s.id === storeId.value))
const storeNames = computed(() => {
  const names = new Map<number, string[]>()
  for (const store of stores.value)
    for (const id of store.sources) {
      if (!names.has(id)) names.set(id, [])
      names.get(id)!.push(store.title)
    }
  return names
})
const visibleSources = computed(() => sources.value.filter((s) => (s.kind === 'vod') === isVod.value))
const filteredSources = computed(() => {
  if (!selectedStore.value) return visibleSources.value
  const ids = new Set(selectedStore.value.sources)
  return visibleSources.value.filter((s) => ids.has(s.id))
})
const syncing = computed(() => visibleSources.value.some((s) => state.value.updating.includes(s.id)))
const paged = computed(() => rows.value.slice((page.value - 1) * 20, page.value * 20))
const vodStats = ref<{ titles: number; multiple: number; indexed?: boolean }>({ titles: 0, multiple: 0 })
const cache = ref<{ limitGB: number; bytes: number; warning: string }>()
const draft = ref<number | ''>('')
const cacheNotice = ref('')
const showAdult = ref(false)
const adultNotice = ref('')
const phoneHours = ref<number>()
const phoneDraft = ref<number | ''>('')
const phoneNotice = ref('')
const saving = ref('')
const {
  updates,
  checking,
  checkError,
  showResult,
  local,
  upgradeTarget,
  upgradeMessage,
  upgradeDone,
  upgrade,
  reload,
  checkUpdates,
} = useUpdates(api)
function selectView(name: string, store?: number) {
  storeId.value = store
  view.value = name
  window.history.replaceState(
    null,
    '',
    name === '出口监控' ? '/admin#egress' : name === '运行状态' ? '/admin#runtime' : '/admin',
  )
  importResult.value = adultNotice.value = cacheNotice.value = phoneNotice.value = error.value = ''
}
const used = computed(() => {
  const bytes = cache.value?.bytes || 0
  const unit = bytes ? Math.min(3, Math.floor(Math.log2(bytes) / 10)) : 0
  return Number((bytes / 1024 ** unit).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB'][unit]
})
async function changeCache(clear = false) {
  if (saving.value || !cache.value) return
  if (
    clear &&
    !confirm('清理这台服务器上的全部点播缓存（包括已固定的缓存）？手动下载的视频和观看记录会保留。')
  )
    return
  if (!clear && draft.value === 0 && !confirm('关闭缓存并清理所有视频缓存（包括已固定的缓存）？')) return
  saving.value = clear ? 'clear' : 'save'
  error.value = cacheNotice.value = ''
  try {
    cache.value = await api('cache', clear ? { action: 'clear' } : { limitGB: draft.value })
    cacheNotice.value = clear ? '已清理点播缓存' : draft.value ? '已保存缓存上限' : '已关闭并清理点播缓存'
  } catch (e: any) {
    error.value = e.message
  } finally {
    saving.value = ''
  }
}
async function changeAdult() {
  if (saving.value) return
  saving.value = 'adult'
  error.value = adultNotice.value = ''
  try {
    const result = await api('adult', { showAdult: !showAdult.value })
    showAdult.value = result.showAdult
    adultNotice.value = '已保存，刷新观看页面即可看到变化。'
  } catch (e: any) {
    error.value = e.message
  } finally {
    saving.value = ''
  }
}
async function changePhoneHours() {
  if (saving.value || !validPhoneHours(phoneDraft.value)) return
  saving.value = 'phone'
  error.value = phoneNotice.value = ''
  try {
    const result = await api('phone-retention', { hours: phoneDraft.value })
    phoneHours.value = phoneDraft.value = result.hours
    phoneNotice.value = '已保存，之后准备好的视频将保留 ' + result.hours + ' 小时'
  } catch (e: any) {
    error.value = e.message
  } finally {
    saving.value = ''
  }
}
const stats = computed(() =>
  isVod.value
    ? [
        ['点播来源', visibleSources.value.length],
        ['启用来源', visibleSources.value.filter((s) => s.enabled).length],
        ['已合并片目', vodStats.value.titles],
        ['多源片目', vodStats.value.multiple],
      ]
    : [
        ['频道总数', channels.value.length],
        ['可用频道', channels.value.filter(available).length],
        ['直播线路', state.value.rows.length],
        ['检测通过', state.value.rows.filter(good).length],
      ],
)
async function api(action = '', body?: object) {
  const r = await fetch(
    '/api/admin' + (action ? '/' + action : ''),
    body
      ? {
          method: 'POST',
          headers: { 'X-TVHub': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {},
  )
  if (r.status === 401) logged.value = false
  if (r.status === 404) throw Error('此功能需要重启 TVHub 服务后才能使用')
  const data = await r.json()
  if (!r.ok) throw Error(data.error || '请求失败')
  return data
}
async function load() {
  try {
    const data: AdminOverview = await api()
    logged.value = true
    local.value = data.local
    if (!checking.value) updates.value = data.updates
    stores.value = data.stores || []
    sources.value = data.sources
    guides.value = data.guides || []
    clientSettings.value = { users: data.viewers, lan: data.lan, port: data.port }
    vodStats.value = data.vod
    if (!saving.value) {
      showAdult.value = data.showAdult
      if (!cache.value || draft.value === cache.value.limitGB) draft.value = data.cache.limitGB
      cache.value = data.cache
      if (phoneHours.value === undefined || phoneDraft.value === phoneHours.value)
        phoneDraft.value = data.phoneRetentionHours
      phoneHours.value = data.phoneRetentionHours
    }
  } catch (e: any) {
    if (e.message !== '请先登录') error.value = e.message
  } finally {
    loading.value = false
  }
}
function open(name = '') {
  error.value = address.value = title.value = current.value = password.value = ''
  kind.value = isStore.value ? 'store' : isVod.value ? 'vod' : 'list'
  dialog.value = name
}
async function manageStore(action: string, id?: number) {
  if (action === 'remove' && !confirm('删除多仓订阅？已导入的来源会保留并继续独立同步。')) return
  busy.value = true
  error.value = ''
  try {
    await api(
      'stores',
      action === 'add' ? { action, title: title.value, address: address.value } : { action, id },
    )
    if (action === 'add') {
      open()
      selectView('多仓订阅')
    }
    await load()
  } catch (e: any) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}
async function run(action: string, id?: number) {
  if (action === 'add' && kind.value === 'store') return manageStore('add')
  if (action === 'remove' && !confirm('删除该来源和仅属于它的片目或频道？')) return
  error.value = ''
  busy.value = true
  try {
    const result = await api(
      action,
      action === 'add'
        ? {
            kind: kind.value,
            title: title.value,
            address: address.value,
            defaultKind: isVod.value ? 'vod' : 'list',
          }
        : action === 'login' || action === 'password'
          ? { username: username.value, password: password.value, current: current.value }
          : { id, kind: isVod.value ? 'vod' : 'live', keyword: keyword.value },
    )
    if (['password', 'logout'].includes(action)) {
      logged.value = false
      open()
      return
    }
    if (action === 'add')
      importResult.value =
        kind.value === 'batch'
          ? '已添加 ' + result.added + ' 个来源，跳过 ' + result.skipped + ' 个已有来源'
          : '已添加来源'
    if (action === 'add') storeId.value = undefined
    if (['login', 'add'].includes(action)) open()
    if (action === 'collect') collected.value = keyword.value.trim()
    await Promise.all([load(), refresh()])
  } catch (e: any) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}
async function upload(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0]
  if (file) {
    address.value = await file.text()
    if (!title.value) title.value = file.name
  }
}
let timer = 0
onMounted(() => {
  document.title = 'TVHub · 管理后台'
  void load()
  timer = window.setInterval(() => {
    if (
      !upgradeTarget.value &&
      logged.value &&
      !document.hidden &&
      !['运行状态', '出口监控'].includes(view.value)
    ) {
      void load()
      if (state.value.updating.length || stores.value.some((s) => s.scanning)) void refresh()
    }
  }, 5000)
})
onUnmounted(() => {
  clearInterval(timer)
})
</script>
<template>
  <main class="admin" v-if="!loading">
    <section v-if="upgradeTarget" class="panel login" role="status">
      <h2><RefreshCw v-if="!upgradeDone" class="teal spin" :size="20" />升级到 {{ upgradeTarget }}</h2>
      <p>{{ upgradeMessage }}</p>
      <button v-if="upgradeDone" class="primary" @click="reload">重新打开管理后台</button>
    </section>
    <form v-else-if="!logged" class="panel login" @submit.prevent="run('login')">
      <ShieldCheck :size="34" class="teal" />
      <h1>管理员登录</h1>
      <label>账号<input required v-model="username" autocomplete="username" /></label>
      <label>密码<input required type="password" v-model="password" autocomplete="current-password" /></label>
      <p class="alert" v-if="error">{{ error }}</p>
      <button class="primary" :disabled="busy">登录</button>
    </form>
    <template v-else>
      <div class="row admin-heading">
        <div class="actions">
          <h1>媒体管理</h1>
          <small v-if="updates" title="当前版本">{{ updates.current }}</small>
        </div>
        <div class="actions">
          <button v-if="updates" @click="checkUpdates" :disabled="checking">
            <RefreshCw :size="15" :class="{ spin: checking }" />{{ checking ? '检查中…' : '检查更新' }}
          </button>
          <button @click="open('修改密码')"><KeyRound :size="15" />修改密码</button
          ><button @click="run('logout')"><LogOut :size="15" />退出</button>
        </div>
      </div>
      <section v-if="updates && (updates.available || showResult)" class="panel update" role="status">
        <div>
          <h2 v-if="updates.available" class="teal">
            <ArrowUpCircle :size="18" />发现新版本 {{ updates.latest }}
          </h2>
          <p v-if="checking">正在检查 GitHub 最新稳定版…</p>
          <p v-else-if="checkError || updates.failed" class="bad">
            {{ checkError || '检查更新失败，请稍后重试。' }}
          </p>
          <p v-else-if="!updates.available">当前已是最新版本</p>
          <p v-if="updates.available && updates.portable && local" class="sub">
            校验通过后将自动重启服务，播放和下载会中断。
          </p>
          <p v-else-if="updates.available && updates.portable" class="sub">
            {{
              updates.automatic
                ? '停止服务后，运行 start.cmd 即可自动升级。'
                : '自动升级已关闭。在服务电脑上停止服务后，运行 update.cmd 手动升级。'
            }}
          </p>
          <p v-else-if="updates.available" class="sub">请备份数据后，按源码部署方式更新服务。</p>
          <span v-if="updates.checkedAt" class="sub">
            上次成功检查 {{ new Date(updates.checkedAt).toLocaleString('zh-CN') }}
          </span>
        </div>
        <div class="actions">
          <button
            v-if="updates.available && updates.portable && local"
            class="primary"
            :disabled="checking || updates.failed"
            @click="upgrade"
          >
            <ArrowUpCircle :size="16" />一键升级
          </button>
          <a href="https://github.com/yaoxin940211/TVHub/releases/latest" target="_blank" rel="noopener">
            查看更新日志<ExternalLink :size="14" />
          </a>
          <button v-if="!updates.available && !checking" aria-label="关闭提示" @click="showResult = false">
            <X :size="15" />
          </button>
        </div>
      </section>
      <div
        class="metrics"
        v-if="!['片库设置', '缓存设置', '运行状态', '出口监控', '客户端', '多仓订阅'].includes(view)"
      >
        <section v-for="s in stats" :key="s[0]" class="panel">
          <span>{{ s[0] }}</span><b>{{ s[1] }}</b>
        </section>
      </div>
      <div class="row tools">
        <div class="actions">
          <button
            v-for="v in [
              '直播源',
              '线路检测',
              '点播源',
              '多仓订阅',
              '客户端',
              '片库设置',
              '缓存设置',
              '运行状态',
              '出口监控',
            ]"
            :key="v"
            @click="selectView(v)"
            :class="{ teal: v === view }"
          >
            {{ v }}
          </button>
        </div>
        <div class="actions" v-if="view === '直播源' || isVod || isStore">
          <template v-if="selectedStore">
            <span class="sub">来自 {{ selectedStore.title }}</span>
            <button @click="storeId = undefined">查看全部{{ view }}</button>
          </template>
          <button v-else-if="!isStore" @click="run('sync')" :disabled="syncing || busy">
            <RefreshCw :size="16" />全部同步
          </button>
          <button @click="transfer = 'import'" :disabled="busy"><Upload :size="16" />导入来源</button>
          <button @click="transfer = 'export'" :disabled="busy"><Download :size="16" />导出来源</button>
          <button v-if="isStore" class="primary" @click="open('添加多仓订阅')">
            <Plus :size="17" />添加多仓订阅
          </button>
          <button v-else-if="!selectedStore" class="primary" @click="open('添加来源')">
            <Plus :size="17" />添加来源
          </button>
        </div>
        <div class="actions" v-else-if="view === '线路检测'">
          <button @click="run('check')" :disabled="!!state.pending || busy">
            <Activity :size="16" />{{ state.pending ? '检测中 · 剩余 ' + state.pending : '重新检测全部' }}
          </button>
        </div>
      </div>
      <SourceTransfer
        v-if="transfer"
        :mode="transfer"
        :api="api"
        :sources="sources"
        :stores="stores"
        :fallback="isStore ? 'store' : isVod ? 'vod' : 'list'"
        @close="transfer = undefined"
        @imported="finishTransfer"
      />
      <p class="teal" role="status" v-if="importResult && !dialog">{{ importResult }}</p>
      <p class="alert" v-if="error && !dialog">{{ error }}</p>
      <form class="collect" v-if="isVod && !selectedStore" @submit.prevent="run('collect')">
        <input v-model="keyword" placeholder="输入片名补采历史影片" maxlength="80" required /><button
          class="primary"
          :disabled="syncing || busy || !keyword.trim()"
        >
          按片名采集</button
        ><span class="sub">首次全量采集，之后每小时增量更新。未上架记录含其他分类或缺少播放直链的片目。</span>
        <a v-if="collected && !syncing" class="teal" :href="'/vod?q=' + encodeURIComponent(collected)"
          >查看《{{ collected }}》搜索结果</a
        >
      </form>
      <section class="panel cache" v-if="view === '缓存设置' && cache">
        <h2><HardDrive :size="20" class="teal" />点播视频缓存</h2>
        <div class="usage">
          <span
            >已用 <b>{{ used }}</b></span
          >
          <span>{{ cache.limitGB ? '上限 ' + cache.limitGB + ' GB' : '已关闭' }}</span>
        </div>
        <progress aria-label="缓存空间使用量" :value="cache.bytes" :max="cache.limitGB * 1024 ** 3 || 1" />
        <p class="sub">所有设备共用服务电脑上的缓存。空间不足时，自动清理最久未使用的视频分片。</p>
        <form @submit.prevent="changeCache()">
          <label for="cacheLimit">缓存上限（GB）</label>
          <div class="actions">
            <input
              id="cacheLimit"
              type="number"
              min="0"
              step="1"
              required
              v-model.number="draft"
              :disabled="!!saving"
              @input="cacheNotice = ''"
            />
            <button class="primary" :disabled="!!saving || draft === cache.limitGB || draft === ''">
              {{ saving === 'save' ? '保存中…' : '保存上限' }}
            </button>
          </div>
          <span class="sub">默认 50 GB，按需占用。调低上限会清理超出的部分，设为 0 会关闭并清空缓存。</span>
        </form>
        <div class="actions cleanup">
          <button type="button" :disabled="!!saving" @click="changeCache(true)">
            <Trash2 :size="16" />{{ saving === 'clear' ? '清理中…' : '清理缓存' }}
          </button>
          <span class="sub">保留手动下载的视频、封面和观看记录。</span>
        </div>
        <p class="teal" role="status" v-if="cacheNotice">{{ cacheNotice }}</p>
        <p class="alert" v-if="cache.warning">{{ cache.warning }}</p>
        <form v-if="phoneHours !== undefined" class="retention" @submit.prevent="changePhoneHours">
          <h2><Smartphone :size="20" class="teal" />手机下载中心</h2>
          <label for="phoneHours">视频保留时间（小时）</label>
          <div class="actions">
            <input
              id="phoneHours"
              type="number"
              min="1"
              :max="maxPhoneHours"
              step="1"
              required
              v-model.number="phoneDraft"
              :disabled="!!saving"
              @input="phoneNotice = ''"
            />
            <button
              class="primary"
              :disabled="!!saving || phoneDraft === phoneHours || !validPhoneHours(phoneDraft)"
            >
              {{ saving === 'phone' ? '保存中…' : '保存时间' }}
            </button>
          </div>
          <span class="sub"
            >默认 {{ defaultPhoneHours }} 小时，可填 1 到
            {{ maxPhoneHours }} 的整数。从每集准备完成时开始计时，已就绪的视频保留原到期时间。</span
          >
          <span class="teal" role="status" v-if="phoneNotice">{{ phoneNotice }}</span>
        </form>
      </section>
      <div v-else-if="view === '片库设置'" class="catalog-settings">
        <section class="panel cache">
          <div class="row">
            <h2><ShieldCheck :size="20" class="teal" />显示成人影片</h2>
            <button
              type="button"
              class="visibility"
              role="switch"
              aria-label="显示成人影片"
              aria-describedby="adultHint"
              :aria-checked="showAdult"
              :disabled="!!saving"
              @click="changeAdult"
            >
              {{ saving === 'adult' ? '保存中…' : showAdult ? '已开启' : '已关闭' }}
            </button>
          </div>
          <p id="adultHint" class="sub">
            影响所有设备的网页和 Emby
            片库。网页只在「里番」页签展示成人影片。关闭后，仅显示下方规则明确放行的成人影片。
          </p>
          <p class="sub">自动识别可能有遗漏或误判。隐藏不会删除片库记录和已下载文件。</p>
          <p v-if="adultNotice" class="teal" role="status">{{ adultNotice }}</p>
        </section>
        <CatalogRules
          :api="api"
          :sources="sources"
          :show-adult="showAdult"
          :locked="!!saving"
          @changed="load"
        />
      </div>
      <section v-else-if="isStore" class="panel stores">
        <h2>多仓订阅</h2>
        <p class="sub">
          每 6 小时检查一次 TVBox
          配置。通过验证的新来源会自动加入点播源或直播源，停用或删除多仓不会影响已导入的来源。
        </p>
        <p v-if="!stores.length" class="empty">暂无订阅。点击“添加多仓订阅”，粘贴多仓或单仓配置地址。</p>
        <div class="store" v-for="store in stores" :key="store.id">
          <div class="row">
            <strong :title="store.address">{{ store.title }}</strong>
            <div class="actions">
              <button
                :disabled="busy || !store.enabled || store.scanning"
                @click="manageStore('sync', store.id)"
              >
                <RefreshCw :size="15" />{{ store.scanning ? '扫描中' : '立即扫描' }}
              </button>
              <button :disabled="busy" @click="manageStore('toggle', store.id)">
                {{ store.enabled ? '停用' : '启用' }}
              </button>
              <button
                :disabled="busy"
                :aria-label="'删除多仓订阅 ' + store.title"
                @click="manageStore('remove', store.id)"
              >
                <Trash2 :size="15" />
              </button>
            </div>
          </div>
          <p class="sub">{{ store.address }}</p>
          <div class="actions">
            <button class="teal" @click="selectView('点播源', store.id)" :disabled="!store.vod">
              点播源 {{ store.vod }}
            </button>
            <button class="teal" @click="selectView('直播源', store.id)" :disabled="!store.live">
              直播源 {{ store.live }}
            </button>
            <span class="sub" role="status">{{
              !store.enabled
                ? '已停用'
                : store.scanning
                  ? '正在读取配置并验证来源…'
                  : store.updated
                    ? '上次扫描新增 ' + store.added + ' 个来源'
                    : '等待扫描'
            }}</span>
            <span v-if="store.updated" class="sub">{{ new Date(store.updated).toLocaleString() }}</span>
          </div>
          <p v-if="store.message && !store.scanning" class="bad sub">{{ store.message }}</p>
        </div>
      </section>
      <Monitor v-else-if="view === '运行状态'" :api="api" />
      <Egress v-else-if="view === '出口监控'" :api="api" />
      <Clients v-else-if="view === '客户端'" v-bind="clientSettings" @changed="load" />
      <div class="panel tablewrap" v-else-if="view !== '线路检测'">
        <table>
          <thead>
            <tr>
              <th>订阅来源</th>
              <th>类型</th>
              <th>{{ isVod ? '本地记录' : '入库数量' }}</th>
              <th v-if="isVod">历史采集</th>
              <th>最近同步</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in filteredSources" :key="s.id">
              <td class="title" :title="s.address">
                {{ s.title }}
                <div v-if="storeNames.has(s.id)" class="sub origin">
                  多仓 · {{ storeNames.get(s.id)?.join('、') }}
                </div>
                <div v-for="(hint, i) in guides.filter((g) => g.source === s.id)" :key="hint.address">
                  <button class="teal" :title="hint.address" @click="suggest(s, hint.address)">
                    添加推荐节目单 {{ i + 1 }}
                  </button>
                </div>
              </td>
              <td>
                {{
                  s.kind === 'vod'
                    ? '苹果 CMS'
                    : s.kind === 'epg'
                      ? '节目单'
                      : s.kind === 'inline'
                        ? '本地导入'
                        : '在线订阅'
                }}
              </td>
              <td v-if="isVod">
                {{ (s.count + (s.archived || 0)).toLocaleString() }} 条
                <div class="sub">未上架 {{ (s.archived || 0).toLocaleString() }}</div>
              </td>
              <td v-else>{{ s.count }}</td>
              <td v-if="isVod">
                <template v-if="s.pages">
                  {{ s.done }} / {{ s.pages }} 页
                  <progress :value="s.done" :max="s.pages" :aria-label="s.title + '历史采集进度'" />
                </template>
                <template v-else>待采集</template>
              </td>
              <td>{{ s.updated ? new Date(s.updated).toLocaleString() : '—' }}</td>
              <td :class="s.error ? 'bad' : s.enabled ? 'teal' : ''">
                {{
                  s.changing
                    ? (s.changing === 'remove' ? '移除中' : '更新片库') +
                      ' · ' +
                      s.processed +
                      ' / ' +
                      s.count
                    : !s.enabled
                      ? '已停用'
                      : s.error ||
                        (state.updating.includes(s.id)
                          ? '同步中'
                          : isVod && !s.finished
                            ? '等待续采'
                            : '正常')
                }}
              </td>
              <td>
                <div class="actions">
                  <button :disabled="!s.enabled || state.updating.includes(s.id)" @click="run('sync', s.id)">
                    同步</button
                  ><button :disabled="busy || !!s.changing" @click="run('toggle', s.id)">
                    {{ s.enabled ? '停用' : '启用' }}</button
                  ><button title="删除" :disabled="busy || !!s.changing" @click="run('remove', s.id)">
                    <Trash2 :size="15" />
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <template v-else>
        <div class="actions">
          <input placeholder="按频道名称筛选" v-model="filter" @input="page = 1" /><select
            v-model="category"
            @change="page = 1"
          >
            <option
              v-for="t in ['全部', '可用', '失败', '待检测', '仅一条可用', '暂无可用', '缺节目单', '隔离中']"
              :key="t"
            >
              {{ t }}
            </option>
          </select>
        </div>
        <div class="panel tablewrap">
          <table>
            <thead>
              <tr>
                <th>频道 / 线路编号</th>
                <th>来源</th>
                <th>分辨率</th>
                <th>取样耗时</th>
                <th>成功 / 检测</th>
                <th>播放 / 卡顿</th>
                <th>状态</th>
                <th>检测时间</th>
                <th>下次复查</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="l in paged" :key="l.id">
                <td>{{ full(l.name) }} · #{{ l.id }}</td>
                <td>{{ l.source }}</td>
                <td>{{ labelQuality(l.height, l.codec, !!l.hdr) || '—' }}</td>
                <td>{{ l.elapsed ? l.elapsed + ' ms' : '—' }}</td>
                <td>{{ l.successes }} / {{ l.attempts }}</td>
                <td>{{ l.health ? l.health.plays + ' / ' + l.health.stalls : '—' }}</td>
                <td :class="l.error ? 'bad' : good(l) ? 'teal' : ''">
                  {{
                    state.running.includes(l.id)
                      ? '检测中'
                      : (l.isolated ? '隔离中 · ' : '') + (l.error || (l.checked ? '可用' : '待检测'))
                  }}
                </td>
                <td>{{ l.checked ? time(l.checked) : '—' }}</td>
                <td>
                  {{
                    l.checked && l.recheckAt
                      ? new Date(l.recheckAt).toLocaleString('zh-CN', {
                          month: '2-digit',
                          day: '2-digit',
                          hour: '2-digit',
                          minute: '2-digit',
                          hour12: false,
                        })
                      : '—'
                  }}
                </td>
                <td><button @click="run('check', l.id)">重测</button></td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="actions">
          <button :disabled="page <= 1" @click="page--">上一页</button>{{ page }} / {{ count
          }}<button :disabled="page >= count" @click="page++">下一页</button>
        </div>
      </template>
      <div v-if="dialog" class="shade" @click.self="open()">
        <form class="dialog" @submit.prevent="run(dialog === '修改密码' ? 'password' : 'add')">
          <div class="row">
            <h2><Radio :size="19" />{{ dialog }}</h2>
            <button type="button" @click="open()"><X :size="20" /></button>
          </div>
          <template v-if="dialog === '修改密码'"
            ><label
              >当前密码<input
                type="password"
                autocomplete="current-password"
                v-model="current"
                required /></label
            ><label
              >新密码<input
                type="password"
                minlength="10"
                maxlength="128"
                v-model="password"
                autocomplete="new-password"
                required
                placeholder="至少 10 位，保存后需要重新登录" /></label
          ></template>
          <template v-else>
            <label v-if="!isStore"
              >来源类型<select v-model="kind" @change="address = ''">
                <option value="vod" v-if="isVod">苹果 CMS V10 JSON 接口</option>
                <template v-else>
                  <option value="list">在线 M3U / TXT 订阅</option>
                  <option value="inline">手动输入或上传 M3U / TXT</option>
                  <option value="epg">XMLTV 节目单</option>
                </template>
                <option value="store">TVBox 多仓订阅</option>
                <option v-if="vodStats.indexed !== undefined" value="batch">批量导入订阅地址</option>
              </select></label
            >
            <template v-if="kind === 'store'">
              <label>多仓名称<input v-model="title" maxlength="80" placeholder="可选，默认使用域名" /></label>
              <p class="sub">
                保存后自动扫描并同步苹果 CMS 点播接口和 M3U / TXT
                直播列表。仅添加可信且有权使用的订阅，不运行第三方插件。
              </p>
            </template>
            <label v-else-if="kind !== 'batch'"
              >来源名称<input v-model="title" required maxlength="80"
            /></label>
            <template v-if="kind === 'inline'"
              ><input type="file" accept=".txt,.m3u,.m3u8" @change="upload" /><textarea
                v-model="address"
                rows="5"
                placeholder="频道名,https://example.com/live.m3u8"
                required
              ></textarea>
            </template>
            <template v-else-if="kind === 'batch'">
              <label
                >订阅列表<textarea
                  v-model="address"
                  rows="7"
                  required
                  placeholder="直播,频道列表,https://example.org/list.m3u&#10;节目单,节目预告,https://example.org/guide.xml.gz&#10;点播,影片库,https://example.org/api/"
                />
              </label>
              <p class="sub">
                每行填写类型、名称和地址，用逗号分隔。只填地址时按当前页面类型导入，每批最多 30
                个。请使用有权访问的来源。
              </p>
            </template>
            <label v-else
              >订阅地址<input
                type="url"
                v-model="address"
                required
                :placeholder="
                  kind === 'store'
                    ? 'https://example.org/tvbox.json'
                    : isVod
                      ? 'https://example.org/api.php/provide/vod/'
                      : 'https://'
                "
            /></label>
          </template>
          <p v-if="error" class="alert">{{ error }}</p>
          <button class="primary" :disabled="busy">保存</button>
        </form>
      </div>
    </template>
  </main>
</template>
<style scoped>
.admin form.collect {
  display: flex;
  flex-flow: row wrap;
  gap: 10px;
  align-items: center;
}
.admin {
  max-width: 1250px;
  padding: 36px 0 60px;
}
.stores {
  padding: clamp(16px, 3vw, 28px);
}
.stores h2 {
  font-size: 18px;
}
.stores .store {
  border-top: 1px solid var(--border);
  padding-top: 18px;
  margin-top: 18px;
}
.stores .row {
  flex-wrap: wrap;
  gap: 12px;
}
.stores p {
  margin: 8px 0 12px;
}
.tools .sub,
.stores strong,
.stores p,
.origin,
td.title {
  overflow-wrap: anywhere;
  white-space: normal;
}
.stores .empty {
  text-align: center;
  padding: 32px 0;
}
.catalog-settings {
  display: grid;
  gap: 16px;
  width: min(100%, 850px);
  grid-template-columns: minmax(0, 1fr);
}
.catalog-settings .cache {
  width: 100%;
}
.cache {
  padding: clamp(18px, 3vw, 30px);
  width: min(100%, 760px);
}
.cache h2 {
  gap: 10px;
  font-size: 18px;
}
.usage {
  display: flex;
  justify-content: space-between;
  margin-top: 24px;
  color: #acb4c0;
}
.usage b {
  color: var(--accent);
}
.visibility {
  min-height: 44px;
  flex-shrink: 0;
  font-size: 14px;
  color: #acb4c0;
}
.visibility::after {
  content: '';
  width: 42px;
  height: 24px;
  border-radius: 12px;
  background: radial-gradient(circle at 12px center, white 8px, transparent 9px) #505966;
}
.visibility[aria-checked='true'] {
  color: var(--accent);
}
.visibility[aria-checked='true']::after {
  background: radial-gradient(circle at 30px center, #08271f 8px, transparent 9px) var(--accent);
}
.cache progress {
  width: 100%;
  height: 9px;
  margin-top: 10px;
}
.cache form {
  gap: 9px;
  margin: 24px 0;
}
.cache input {
  width: 120px;
}
.cache .retention {
  border-top: 1px solid var(--border);
  padding-top: 20px;
  margin-bottom: 0;
}
.retention h2 {
  margin-bottom: 10px;
}
.cleanup {
  border-top: 1px solid var(--border);
  padding-top: 20px;
}
.cleanup button {
  border: 1px solid #66443e;
  border-radius: 8px;
  color: #ffad91;
  padding: 9px 13px;
}
.cache p {
  margin-top: 12px;
}
form,
.admin,
.admin label {
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.admin label {
  gap: 7px;
  color: #a7b1c2;
}
label input,
label select {
  color: white;
}
.login {
  width: min(410px, 100%);
  padding: 35px;
  margin: 8vh auto;
}
.login h1 {
  margin-bottom: 5px;
}
.admin-heading,
.tools {
  flex-wrap: wrap;
}
.update {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  padding: 16px 20px;
}
.update h2 {
  font-size: 15px;
}
.update p.sub {
  margin: 4px 0;
}
.update a {
  color: var(--accent);
  font-size: 13px;
}
.actions {
  gap: 10px;
  flex-wrap: wrap;
}
.actions button {
  font-size: 13px;
}
button.primary {
  background: var(--accent);
  color: #08271f;
  font-weight: 650;
  border: 0;
  padding: 11px 18px;
  border-radius: 8px;
}
.metrics {
  display: grid;
  gap: 16px;
  grid-template-columns: repeat(4, 1fr);
  margin: 10px 0;
}
.metrics section {
  padding: 21px;
  color: #9ba7b7;
}
.metrics b {
  display: block;
  color: white;
  font-size: 29px;
  margin-top: 7px;
}
.metrics section:nth-child(even) b {
  color: var(--accent);
}
table {
  border-collapse: collapse;
  text-align: left;
  width: 100%;
}
th,
td {
  white-space: nowrap;
  padding: 18px 16px;
  border-bottom: 1px solid #262c35;
  font-size: 13px;
}
td.title {
  font-weight: 600;
  max-width: 270px;
}
progress {
  display: block;
  margin-top: 6px;
  width: 108px;
  height: 6px;
  accent-color: var(--accent);
}
tr:last-child td {
  border: none;
}
th {
  font-weight: 500;
  color: #95a1b2;
  background: #191e26;
}
td .actions {
  flex-wrap: nowrap;
}
td .actions button {
  padding: 5px 9px;
}
.bad {
  color: #ffad91;
}
@media (max-width: 680px) {
  .metrics {
    grid-template-columns: repeat(2, 1fr);
    gap: 10px;
  }
  .metrics section {
    padding: 14px;
  }
  .tools .actions:first-child {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    width: 100%;
    gap: 6px;
  }
  .tools .actions:first-child .teal {
    background: var(--soft);
  }
  .tools {
    align-items: start;
    flex-direction: column;
  }
  .actions button {
    padding: 8px;
  }
  .admin {
    padding-top: 20px;
  }
}
</style>
