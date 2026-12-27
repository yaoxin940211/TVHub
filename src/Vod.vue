<script setup lang="ts">
import { mobileControls } from './client'
import { local } from './transfer-client'
import { ref, onMounted, onBeforeUnmount, defineAsyncComponent } from 'vue'
import {
  Play,
  Search,
  X,
  ChevronLeft,
  ChevronRight,
  Heart,
  Film as FilmIcon,
  Layers,
  Trash2,
} from '@lucide/vue'
import { deleteHistory, historyList, loadViewer, position, viewer, type Film } from './vod-client'
import { adultTabName } from './shared/vod'
import { useVodLibrary } from './use-vod-library'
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
const props = defineProps<{ view: number; manager: boolean }>()
const params = new URLSearchParams(location.search)
const film = params.get('film')
const DownloadQueue = defineAsyncComponent(() => import('./DownloadQueue.vue'))
const {
  categories,
  year,
  area,
  years,
  areas,
  draft,
  category,
  sort,
  page,
  liked,
  history,
  items,
  feature,
  total,
  pages,
  syncing,
  error,
  busy,
  failed,
  showCarousel,
  highlights,
  favorite,
  back,
  link,
  load,
  search,
  clearSearch,
  flip,
  jump,
  q,
} = useVodLibrary(props, params, film)
const historyBusy = ref(false)
const historyError = ref('')
async function removeHistory(item: Film) {
  const owner = viewer.value ? '账号「' + viewer.value.name + '」' : '此浏览器'
  if (historyBusy.value || !confirm('删除' + owner + '中《' + item.name + '》的观看记录和所有分集进度？'))
    return
  historyBusy.value = true
  historyError.value = ''
  try {
    history.value = await deleteHistory(item.film)
    await load()
  } catch (e) {
    historyError.value =
      e instanceof Error && !(e instanceof TypeError) ? e.message : '删除观看记录失败，请稍后重试'
  } finally {
    historyBusy.value = false
  }
}
async function refreshHistory() {
  if (film || !ready.value || historyBusy.value || document.hidden) return
  historyBusy.value = true
  try {
    if (viewer.value) await loadViewer()
    history.value = historyList()
    if (props.view === 2 || category.value === adultTabName) await load()
  } catch {
    loginError.value = '暂时无法更新观看进度'
  } finally {
    historyBusy.value = false
  }
}
onMounted(async () => {
  if (props.manager) {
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
})
</script>
<template>
  <p v-if="!ready" class="empty">正在打开片库…</p>
  <main v-else-if="manager" class="vod">
    <DownloadQueue v-if="local" page />
    <p v-else class="empty">
      请在服务电脑上用 127.0.0.1 或 localhost 管理下载。
      <template v-if="mobileControls">手机可在点播页选择「下载到手机」。</template>
    </p>
  </main>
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
        <h2>
          {{ view === 1 ? '收藏的影片' : view === 2 ? '点播历史' : '影视片库' }}<small>{{ total }}</small>
        </h2>
        <div class="vod-search" role="search">
          <div class="search">
            <Search :size="17" />
            <input
              :placeholder="
                category === adultTabName ? '在里番中搜索片名、演员或导演' : '搜索片名、演员或导演'
              "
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
        <div class="tabs" :class="{ extended: categories.includes(adultTabName) }">
          <button
            v-for="c in categories"
            :key="c"
            @click="category = c"
            :aria-pressed="c === category"
            :class="{ chosen: c === category }"
          >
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
      <p v-if="historyError" class="alert" role="alert">{{ historyError }}</p>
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
          <button
            v-if="view === 2"
            class="save remove-history"
            title="删除观看记录"
            :aria-label="'删除《' + item.name + '》的观看记录'"
            :disabled="historyBusy"
            @click="removeHistory(item)"
          >
            <Trash2 :size="16" />
          </button>
        </section>
      </div>
      <p v-else-if="!error" class="empty">
        {{
          busy || syncing
            ? '正在加载片库…'
            : category === adultTabName
              ? '里番暂无匹配影片'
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
.remove-history {
  margin-top: 38px;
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
  .tabs.extended {
    width: 100%;
    justify-content: space-between;
    gap: 0;
  }
  .tabs.extended button {
    padding-inline: clamp(2px, 1.25vw, 6px);
  }
  .posters {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
