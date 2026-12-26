<script setup lang="ts">
import { computed, ref, watch, onMounted, onBeforeUnmount, defineAsyncComponent } from 'vue'
import { Play, Search, X, ChevronLeft, ChevronRight, Heart, Film as FilmIcon, Layers } from '@lucide/vue'
import { type Film, read, save, historyList, request, position } from './vod-client'
import { loadViewer, viewer } from './vod-client'
import Downloads from './Downloads.vue'
import VodCarousel from './VodCarousel.vue'
const ready = ref(false),
  loginOpen = ref(false),
  username = ref(''),
  password = ref(''),
  loginError = ref('')
async function account() {
  try {
    const r = await fetch('/api/viewer/' + (viewer.value ? 'logout' : 'login'), {
      method: 'POST',
      headers: { 'X-TVHub': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: username.value, password: password.value }),
    })
    if (!r.ok) throw Error((await r.json()).error || '登录失败')
    location.reload()
  } catch (e: any) {
    loginError.value = e.message
  }
}
const Player = defineAsyncComponent(() => import('./VodPlayer.vue'))
const props = defineProps<{ view: number }>()
const params = new URLSearchParams(location.search)
const film = params.get('film')
const manager = params.has('downloads')
const DownloadQueue = defineAsyncComponent(() => import('./DownloadQueue.vue'))
const categories = ['全部', '电影', '电视剧', '综艺', '动漫', '纪录片', '短剧']
const year = ref(params.get('year') || ''),
  area = ref(params.get('area') || '')
const years = ref<string[]>([]),
  areas = ref<string[]>([])
const q = ref(params.get('q') || ''),
  draft = ref(q.value),
  category = ref(params.get('category') || '全部'),
  sort = ref(params.get('sort') || 'latest'),
  page = ref(Math.max(1, Number(params.get('page')) || 1))
const liked = ref(read<string[]>('favorites', []))
const history = ref(historyList())
const recent = computed(() =>
  Object.keys(history.value).sort((a, b) => history.value[b].at - history.value[a].at),
)
const ids = computed(() => (props.view === 1 ? liked.value : recent.value))
const items = ref<Film[]>([]),
  feature = ref<Film>(),
  total = ref(0),
  pages = ref(1),
  syncing = ref(false),
  error = ref(''),
  busy = ref(true)
const failed = ref(new Set<string>())
const showCarousel = computed(
  () =>
    !film &&
    !props.view &&
    (Boolean(q.value.trim()) ||
      (!year.value && !area.value && category.value === '全部' && page.value === 1)),
)
const movies = ref<Film[]>([])
const highlights = computed(() => {
  const first = feature.value
  const candidates = movies.value.length
    ? movies.value
    : q.value.trim()
      ? []
      : items.value.filter((item) => item.category === '电影')
  if (!first && !candidates.length) return q.value.trim() ? [] : items.value.slice(0, 5)
  return (first ? [first, ...candidates.filter((item) => item.film !== first.film)] : candidates).slice(0, 5)
})
function favorite(id: string) {
  liked.value = liked.value.includes(id)
    ? liked.value.filter((i) => i !== id)
    : [id, ...liked.value].slice(0, 100)
  save('favorites', liked.value)
  if (props.view === 1 && !film) void load()
}
const query = computed(() => {
  const p = new URLSearchParams()
  if (props.view) p.set('view', String(props.view))
  if (q.value.trim()) p.set('q', q.value.trim())
  if (category.value !== '全部') p.set('category', category.value)
  if (year.value) p.set('year', year.value)
  if (area.value) p.set('area', area.value)
  if (sort.value !== 'latest') p.set('sort', sort.value)
  if (page.value > 1) p.set('page', String(page.value))
  return p
})
const back = computed(() => '/vod' + (query.value.size ? '?' + query.value : ''))
function link(id: string) {
  const p = new URLSearchParams(query.value)
  p.set('film', id)
  return '/vod?' + p
}
let seq = 0,
  timer = 0,
  refreshTimer = 0
async function load() {
  const key = ++seq
  window.clearTimeout(refreshTimer)
  busy.value = true
  error.value = ''
  const p = new URLSearchParams(query.value)
  if (props.view) p.set('ids', ids.value.join(',') || 'none')
  window.history.replaceState(null, '', back.value)
  try {
    const data = await request<{
      items: Film[]
      total: number
      pages: number
      syncing: boolean
      feature?: Film
      featuredMovies?: Film[]
      years: string[]
      areas: string[]
    }>('/api/vod?' + p)
    if (seq !== key) return
    items.value = props.view
      ? data.items.sort((a, b) => ids.value.indexOf(a.film) - ids.value.indexOf(b.film))
      : data.items
    total.value = data.total
    pages.value = props.view ? 1 : data.pages
    syncing.value = data.syncing
    if (showCarousel.value) {
      feature.value = data.feature
      if (data.featuredMovies) movies.value = data.featuredMovies
      else if ((q.value.trim() || data.items.length) && !movies.value.length) {
        // An already running server may still return only the original single feature.
        void request<{ items: Film[]; featuredMovies?: Film[]; feature?: Film }>('/api/vod')
          .then((result) => {
            if (!movies.value.length)
              movies.value = result.featuredMovies?.length ? result.featuredMovies : result.items
            if (!feature.value) feature.value = result.feature
          })
          .catch(() => {})
      }
    }
    years.value = data.years
    areas.value = data.areas
    if (data.syncing) refreshTimer = window.setTimeout(load, items.value.length ? 15000 : 6000)
  } catch (e: any) {
    if (key === seq) error.value = e.message
  } finally {
    if (key === seq) busy.value = false
  }
}
function search(event?: KeyboardEvent) {
  if (event?.isComposing || event?.keyCode === 229 || event?.repeat) return
  window.clearTimeout(timer)
  q.value = draft.value.trim()
  page.value = 1
  void load()
}
function clearSearch() {
  draft.value = ''
  search()
}
watch([category, sort, year, area], () => {
  window.clearTimeout(timer)
  page.value = 1
  timer = window.setTimeout(load, 220)
})
function flip(delta: number) {
  page.value += delta
  void load()
  document.querySelector('.library')?.scrollIntoView()
}
function jump(event: Event) {
  const input = event.target as HTMLInputElement
  const number = Math.floor(input.valueAsNumber)
  if (number >= 1 && number <= pages.value && number !== page.value) flip(number - page.value)
  input.value = String(page.value)
}
async function refreshHistory() {
  if (film || !ready.value || !viewer.value || document.hidden) return
  try {
    await loadViewer()
    history.value = historyList()
    if (props.view === 2) void load()
  } catch {
    loginError.value = '暂时无法更新观看进度'
  }
}
onMounted(async () => {
  if (manager) {
    document.title = 'TVHub · 下载管理'
    ready.value = true
    return
  }
  document.title = 'TVHub · 影视点播'
  document.addEventListener('visibilitychange', refreshHistory)
  try {
    await loadViewer(film)
    history.value = historyList()
  } catch {
    loginError.value = '同步暂时不可用，正在使用本机记录'
  }
  ready.value = true
  if (!film) void load()
})
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', refreshHistory)
  clearTimeout(timer)
  clearTimeout(refreshTimer)
})
</script>
<template>
  <p v-if="!ready" class="empty">正在打开片库…</p>
  <main v-else-if="manager" class="vod"><DownloadQueue page /></main>
  <Player v-else-if="film" :id="film" :back="back" :liked="liked.includes(film)" @like="favorite(film)" />
  <main v-else class="vod">
    <div class="viewer">
      <span class="sub">{{
        viewer ? viewer.name + ' · 进度已同步' : '登录观看账号，在其他设备继续播放'
      }}</span>
      <button @click="viewer ? account() : (loginOpen = !loginOpen)">
        {{ viewer ? '退出账号' : loginOpen ? '取消' : '观看登录' }}
      </button>
      <form v-if="loginOpen" @submit.prevent="account">
        <input v-model="username" required placeholder="观看账号" autocomplete="username" />
        <input
          v-model="password"
          required
          placeholder="观看密码"
          type="password"
          autocomplete="current-password"
        />
        <button class="primary">登录</button>
      </form>
      <span v-if="loginError" class="alert">{{ loginError }}</span>
    </div>
    <VodCarousel
      v-if="showCarousel && highlights.length"
      :films="highlights"
      :featured="feature?.film"
      :liked="liked"
      :history="history"
      :link="link"
      @favorite="favorite"
    />
    <section class="library">
      <div class="row heading">
        <div class="row">
          <h2>
            {{ view === 1 ? '收藏的影片' : view === 2 ? '点播历史' : '影视片库' }}<small>{{ total }}</small>
          </h2>
          <Downloads />
        </div>
        <div class="vod-search" role="search">
          <div class="search">
            <Search :size="17" />
            <input
              placeholder="搜索片名、演员或导演"
              aria-label="搜索片名、演员或导演"
              v-model="draft"
              @keydown.enter="search"
              @keydown.esc="draft = ''"
            />
            <button v-if="draft" type="button" aria-label="清空搜索框" @click="clearSearch">
              <X :size="16" />
            </button>
          </div>
          <button type="button" class="search-submit" @click="search()">搜索</button>
        </div>
      </div>
      <div class="row choices">
        <div class="tabs">
          <button v-for="c in categories" :key="c" @click="category = c" :class="{ chosen: c === category }">
            {{ c }}
          </button>
        </div>
        <div class="pickers">
          <select aria-label="年份" v-model="year">
            <option value="">全部年份</option>
            <option v-for="y in years" :key="y">{{ y }}</option>
          </select>
          <select aria-label="地区" v-model="area">
            <option value="">全部地区</option>
            <option v-for="a in areas" :key="a" :value="a">
              {{ ['大陆', '香港', '台湾', '澳门'].includes(a) ? '中国' + a : a }}
            </option>
          </select>
          <select aria-label="排序方式" v-if="!view" v-model="sort">
            <option value="latest">最近更新</option>
            <option value="sources">多源优先</option>
          </select>
        </div>
      </div>
      <p class="alert" v-if="error">{{ error }} <button @click="load">重试</button></p>
      <div class="posters" v-if="items.length">
        <section class="poster" v-for="item in items" :key="item.film">
          <a :href="link(item.film)" :title="item.name" target="_blank" rel="noopener">
            <div class="cover">
              <img
                v-if="!failed.has(item.film)"
                :src="'/api/vod/' + item.film + '/poster'"
                loading="lazy"
                alt=""
                @error="failed.add(item.film)"
              />
              <span v-else class="missing"><FilmIcon :size="30" />{{ item.name }}</span>
              <span class="source-tag" v-if="item.sources > 1"
                ><Layers :size="13" />{{ item.sources }} 源</span
              >
              <span class="badge">{{
                history[item.film]?.time
                  ? '看到 ' + history[item.film].label + ' ' + position(history[item.film].time)
                  : item.remark
              }}</span>
              <i
                v-if="history[item.film]?.time && history[item.film]?.duration"
                :style="{ width: (100 * history[item.film].time) / history[item.film].duration + '%' }"
              ></i>
              <span class="open"><Play :size="28" fill="currentColor" /></span>
            </div>
            <strong>{{ item.name }}</strong><span class="sub">{{
              [item.year, item.area, item.category].filter(Boolean).join(' · ')
            }}</span>
          </a>
          <button
            class="save"
            :class="{ teal: liked.includes(item.film) }"
            @click="favorite(item.film)"
            :title="liked.includes(item.film) ? '取消收藏' : '收藏'"
          >
            <Heart :size="16" :fill="liked.includes(item.film) ? 'currentColor' : 'none'" />
          </button>
        </section>
      </div>
      <p v-else-if="!error" class="empty">
        {{
          busy || syncing
            ? '正在加载片库…'
            : q
              ? '本地暂无匹配影片，可在管理后台按片名补采'
              : view
                ? '这里暂时没有影片'
                : '暂无片目，请检查点播源'
        }}
      </p>
      <div v-if="pages > 1" class="pager">
        <button @click="flip(-1)" :disabled="page <= 1"><ChevronLeft :size="17" />上一页</button>
        <label
          ><input type="number" aria-label="跳转到页码" :value="page" min="1" :max="pages" @change="jump" /> /
          {{ pages }}</label
        >
        <button @click="flip(1)" :disabled="page >= pages">下一页<ChevronRight :size="17" /></button>
      </div>
    </section>
  </main>
</template>
<style scoped>
.viewer,
.viewer form {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.viewer form {
  width: 100%;
}
.viewer input {
  width: 155px;
  max-width: 100%;
  padding: 8px;
}
.viewer button {
  padding: 6px 10px;
  font-size: 13px;
}
.vod {
  width: 94%;
  max-width: 1580px;
  margin: 26px auto 50px;
}
.pager,
.tabs {
  display: flex;
  align-items: center;
  gap: 10px;
}
.library {
  margin-top: 30px;
  scroll-margin-top: 20px;
}
.heading h2 {
  font-size: 22px;
}
.vod-search {
  display: flex;
  gap: 8px;
  width: 394px;
  max-width: 100%;
}
.search {
  flex: 1;
  min-width: 0;
  margin: 0;
  background: #161b22;
}
.search-submit {
  padding: 0 24px;
  border-radius: 9px;
  background: var(--accent);
  color: #0c211d;
  font-weight: 700;
  white-space: nowrap;
}
.search-submit:hover {
  background: #5aefc6;
}
.choices {
  margin: 19px 0 20px;
  flex-wrap: wrap;
}
.pickers {
  display: flex;
  gap: 8px;
  max-width: 100%;
}
.pickers select {
  max-width: 125px;
}
.tabs {
  flex-wrap: wrap;
  gap: 6px;
}
.tabs button,
.pager button {
  padding: 8px 18px;
  border-radius: 8px;
  color: #bbc1cc;
}
.tabs .chosen,
.tabs button:hover {
  background: #183c35;
  color: var(--accent);
}
.choices select {
  font-size: 13px;
  padding: 8px 12px;
  color: #c1cad6;
  background: var(--panel);
}
.posters {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 28px 20px;
}
.poster {
  position: relative;
  min-width: 0;
}
.poster a {
  display: block;
}
.cover {
  position: relative;
  aspect-ratio: 2/3;
  overflow: hidden;
  border-radius: 12px;
  background: #19232c;
}
.cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition: transform 0.3s;
}
.poster:hover img {
  transform: scale(1.045);
}
.open,
.missing {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
}
.missing {
  display: flex;
  flex-flow: column;
  gap: 15px;
  justify-content: center;
  padding: 16px;
  text-align: center;
  font-weight: 600;
  background: linear-gradient(150deg, #263d49, #121923);
}
.open {
  opacity: 0;
  transition: opacity 0.2s;
  background: #0309123a;
}
.poster:hover .open {
  opacity: 1;
}
.badge {
  position: absolute;
  bottom: 0;
  left: 0;
  width: 100%;
  padding: 35px 12px 10px;
  background: linear-gradient(transparent, #03060adc);
  text-align: right;
  color: white;
  font-size: 13px;
}
.poster strong,
.poster .sub,
.badge {
  display: block;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.poster strong {
  margin: 11px 0 4px;
  font-size: 16px;
  font-weight: 600;
}
.source-tag,
.save {
  position: absolute;
  top: 10px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: #091118b8;
  backdrop-filter: blur(7px);
  border-radius: 6px;
}
.source-tag {
  left: 10px;
  font-size: 12px;
  color: white;
  padding: 5px 8px;
}
.save {
  right: 10px;
  padding: 7px;
}
.cover i {
  position: absolute;
  bottom: 0;
  height: 3px;
  background: var(--accent);
  left: 0;
}
.pager {
  justify-content: center;
  gap: clamp(6px, 2vw, 20px);
  margin: 35px auto;
}
.pager input {
  width: 5em;
  text-align: center;
  padding: 7px 2px;
}
.pager label {
  white-space: nowrap;
}
@media (max-width: 440px) {
  .pager button {
    padding: 8px 5px;
  }
}
.pager button {
  background: var(--panel);
}
@media (max-width: 1150px) {
  .posters {
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 24px 16px;
  }
}
@media (max-width: 900px) {
  .posters {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
  .tabs button {
    padding: 7px 10px;
  }
}
@media (max-width: 700px) {
  .posters {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 19px 12px;
  }
  .heading,
  .choices {
    flex-wrap: wrap;
  }
  .vod-search {
    width: 100%;
  }
  .tabs {
    gap: 2px;
  }
  .tabs button {
    font-size: 13px;
    padding: 6px 8px;
  }
  .choices {
    margin: 12px 0;
  }
  .vod {
    margin-top: 12px;
  }
  .library {
    margin-top: 20px;
  }
  .poster strong {
    font-size: 14px;
  }
  .save,
  .source-tag {
    top: 5px;
  }
  .source-tag {
    left: 5px;
  }
  .save {
    right: 5px;
  }
}
@media (max-width: 490px) {
  .posters {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
