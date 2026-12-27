<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, provide, ref, watch } from 'vue'
import PhoneDownload from './PhoneDownload.vue'
import { openPhone } from './phone-client'
import {
  TvMinimalPlay,
  Clapperboard,
  Heart,
  History,
  Trash2,
  ListVideo,
  Settings,
  Search,
  SlidersHorizontal,
  CalendarDays,
  ChevronRight,
  ChevronLeft,
  X,
  Radio,
  SignalZero,
} from '@lucide/vue'
import {
  mobileControls,
  now,
  state,
  channels,
  available,
  offline,
  refresh,
  full,
  time,
  logo,
  type Program,
  type Channel,
} from './client'
import { local } from './transfer-client'
const Admin = defineAsyncComponent(() => import('./Admin.vue'))
const Vod = defineAsyncComponent(() => import('./Vod.vue'))
const params = new URLSearchParams(location.search)
const isVod =
  /^\/vod\/?$/.test(location.pathname) ||
  (['/', '/index.html'].includes(location.pathname) && !params.has('view'))
const isDownloads = isVod && params.has('downloads')
const phone = ref<InstanceType<typeof PhoneDownload>>()
provide(openPhone, (item) => phone.value?.open(item))
const gotoVod = () => {
  location.href = '/vod'
}
const Player = defineAsyncComponent(() => import('./LivePlayer.vue'))
const isAdmin = /^\/admin\/?$/.test(location.pathname)
const view = ref(0),
  category = ref('全部'),
  query = ref(''),
  selected = ref(''),
  onlyGood = ref(true)
const player = ref(),
  guide = ref<Program[]>([]),
  schedule = ref<HTMLDialogElement>()
const read = (key: string): string[] => JSON.parse(localStorage.getItem(key) || '[]')
const favorites = ref(read('favorites')),
  history = ref(read('recent'))
const active = computed(() => channels.value.find((c) => c.name === selected.value))
const brokenLogos = ref(new Set<string>())
function stationLogo(c: Channel) {
  const src = logo(c.name) || c.lines.find((l) => l.logo)?.logo || ''
  return brokenLogos.value.has(src) ? '' : src
}
const ready = computed(() => channels.value.filter(available))
const tabs = ['全部', '央视', '卫视', '地方', '国际', '其他']
const shown = computed(() => {
  const q = query.value.toLowerCase().replaceAll('-', '').trim()
  const names = view.value === 1 ? favorites.value : view.value === 2 ? history.value : null
  const filtered = channels.value.filter(
    (c) =>
      (names
        ? names.includes(c.name)
        : !onlyGood.value || !ready.value.length || available(c) || c.name === selected.value) &&
      (c.category === category.value || category.value === '全部') &&
      (full(c.name) + ' ' + (c.program?.title || '')).toLowerCase().replaceAll('-', '').includes(q),
  )
  if (names) filtered.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name))
  return filtered
})
const nav = ['电视直播', '我的收藏', '最近观看']
function changeView(i: number) {
  if (isVod || isAdmin) {
    location.href = (isVod && i ? '/vod' : '/') + '?view=' + i
    return
  }
  view.value = i
  category.value = '全部'
  query.value = ''
}
function save(name: string) {
  history.value = [name, ...read('recent').filter((n) => n !== name)].slice(0, 50)
  localStorage.setItem('recent', JSON.stringify(history.value))
}
function removeHistory(name: string) {
  if (!confirm('删除「' + full(name) + '」的直播观看记录？')) return
  try {
    const next = read('recent').filter((n) => n !== name)
    localStorage.setItem('recent', JSON.stringify(next))
    history.value = next
  } catch {
    alert('删除观看记录失败，请检查浏览器存储权限')
  }
}
function favorite(name: string) {
  const list = favorites.value
  if (list.includes(name)) list.splice(list.indexOf(name), 1)
  else list.unshift(name)
  localStorage.setItem('favorites', JSON.stringify(list))
}
function switchBy(n: number) {
  const list = shown.value
  if (!list.length) return
  const i = list.findIndex((c) => c.name === selected.value)
  selected.value = list[i < 0 ? 0 : (i + n + list.length) % list.length].name
  player.value?.focus()
}
function tune(c: Channel) {
  if (selected.value === c.name) player.value?.start()
  else selected.value = c.name
  player.value?.focus()
}
function stationKey(e: KeyboardEvent) {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing || e.defaultPrevented) return
  const button = e.target as HTMLElement
  if (!button.matches('.station')) return
  const row = button.parentElement!
  const target =
    e.key === 'ArrowDown' ? row.nextElementSibling : e.key === 'ArrowUp' ? row.previousElementSibling : null
  const station = target?.querySelector<HTMLElement>('.station')
  if (station) {
    e.preventDefault()
    station.focus()
  }
}
let timer = 0,
  tick = 0
async function getGuide() {
  const name = selected.value
  if (name) {
    try {
      const data = await (await fetch('/api/guide?name=' + encodeURIComponent(name))).json()
      if (selected.value === name) guide.value = data
    } catch {}
  }
}
watch(selected, () => {
  guide.value = []
  schedule.value?.close()
  void getGuide()
  requestAnimationFrame(() => {
    const item = document.querySelector<HTMLElement>('.station.selected')
    if (!item) return
    const list = item.closest('.stations')!
    const y = item.getBoundingClientRect().top - list.getBoundingClientRect().top
    if (y < 0 || y + item.offsetHeight > list.clientHeight) list.scrollTop += y - list.clientHeight / 3
  })
})
watch(channels, () => {
  if (isAdmin || active.value) return
  const first = [history.value[0], '湖南卫视', '广州综合', 'CCTV-13', '浙江卫视', 'CCTV-9'].find((n, i) =>
    ready.value.some((c) => c.name === n && (!i || (c.lines[0].elapsed ?? 0) < 2500)),
  )
  selected.value =
    first || ready.value[0]?.name || (!state.value.pending ? channels.value[0]?.name : '') || ''
})
watch(
  () =>
    channels.value
      .filter((c) => c.lines[0]?.recheckAt !== undefined && favorites.value.includes(c.name))
      .flatMap((c) => c.lines.map((l) => l.id))
      .slice(0, 150)
      .join(','),
  (ids) => {
    if (ids)
      void fetch('/api/playback/favorite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-TVHub': '1' },
        body: JSON.stringify({ ids: ids.split(',').map(Number) }),
      }).catch(() => {})
  },
)
const upcoming = computed(() => guide.value.filter((p) => p.end > now.value).slice(0, 3))
const today = computed(() => {
  const d = new Date(now.value)
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 星期${'日一二三四五六'[d.getDay()]}`
})
function updateClock() {
  clearTimeout(tick)
  now.value = Date.now()
  tick = window.setTimeout(updateClock, 10000 - (now.value % 10000))
}
onMounted(() => {
  if (!isAdmin) view.value = Number(params.get('view')) || 0
  if (!isVod && !isAdmin) document.title = 'TVHub · 电视直播'
  updateClock()
  document.addEventListener('visibilitychange', updateClock)
  if (isVod) return
  const poll = async () => {
    await refresh()
    if (!isAdmin && (!guide.value.length || guide.value.at(-1)!.end < now.value || !state.value.pending))
      void getGuide()
    timer = window.setTimeout(poll, state.value.pending || state.value.updating.length ? 5000 : 30000)
  }
  void poll()
})
onUnmounted(() => {
  clearTimeout(timer)
  clearTimeout(tick)
  document.removeEventListener('visibilitychange', updateClock)
})
</script>
<template>
  <header>
    <div class="bar">
      <a class="brand" href="/"><img src="/tv.svg" alt="" />TV<span>Hub</span></a>
      <nav>
        <button :class="{ current: isVod && !isDownloads && !view }" @click="gotoVod">
          <Clapperboard :size="18" />影视点播
        </button>
        <button :class="{ current: !isVod && !isAdmin && view === 0 }" @click="changeView(0)">
          <TvMinimalPlay :size="18" />电视直播
        </button>
        <button
          v-for="(label, i) in nav.slice(1)"
          :key="i"
          @click="changeView(i + 1)"
          :class="{ current: view === i + 1 && !isAdmin && !isDownloads }"
        >
          <component :is="[Heart, History][i]" :size="18" />{{ label }}
        </button>
        <a
          v-if="local"
          href="/vod?downloads=1"
          target="_blank"
          rel="noopener"
          title="在新标签页打开下载管理"
          :class="{ current: isDownloads }"
          :aria-current="isDownloads ? 'page' : undefined"
        >
          <ListVideo :size="18" />下载管理
        </a>
      </nav>
      <div class="right">
        <PhoneDownload v-if="mobileControls && isVod && !isDownloads" ref="phone" />
        <div class="clock">
          {{ today }} <strong>{{ time(now) }}</strong>
        </div>
        <a
          href="/admin"
          target="_blank"
          rel="noopener"
          :class="{ current: isAdmin }"
          aria-label="管理后台"
          title="在新标签页打开管理后台"
        >
          <Settings :size="18" /><span>管理后台</span>
        </a>
      </div>
    </div>
  </header>
  <p class="alert" v-if="offline">无法连接 TVHub，正在重试…</p>
  <Admin v-if="isAdmin" />
  <Vod v-else-if="isVod" :view="view" :manager="isDownloads" />
  <main class="watch" v-else>
    <aside>
      <div class="filters">
        <div class="row">
          <h2>
            {{ view ? nav[view] : '频道列表' }} <small>{{ shown.length }}</small>
          </h2>
          <button
            v-if="!view"
            class="filter"
            :class="{ teal: onlyGood }"
            @click="onlyGood = !onlyGood"
            :aria-pressed="onlyGood"
            title="切换可用频道和所有频道"
          >
            <SlidersHorizontal :size="15" />{{ onlyGood ? '仅可用' : '显示全部' }}
          </button>
        </div>
        <div class="search">
          <Search :size="17" /><input
            v-model="query"
            placeholder="搜索频道或节目"
            aria-label="搜索频道或节目"
          /><button v-if="query" @click="query = ''"><X :size="16" /></button>
        </div>
        <div class="categories">
          <button
            v-for="tab in tabs"
            :key="tab"
            @click="category = tab"
            :class="{ chosen: category === tab }"
          >
            {{ tab }}
          </button>
        </div>
      </div>
      <div class="stations" @keydown="stationKey">
        <div v-for="c in shown" :key="c.name" class="station-row">
          <button
            class="station"
            :class="{ selected: c.name === selected }"
            :aria-current="c.name === selected ? 'true' : undefined"
            @click="tune(c)"
          >
            <span class="logo"
              ><img
                v-if="stationLogo(c)"
                :src="stationLogo(c)"
                @error="brokenLogos.add(stationLogo(c))"
                loading="lazy"
                alt="" /><Radio v-else :size="24"
            /></span>
            <span class="detail"
              ><strong>{{ full(c.name) }}</strong
              ><span>{{
                c.program?.title || (available(c) ? c.category + '频道' : '暂无节目信息')
              }}</span></span
            >
            <span class="levels" v-if="selected === c.name"><i></i><i></i><i></i><i></i></span>
            <SignalZero v-else-if="!available(c)" :size="15" />
            <Heart v-else-if="favorites.includes(c.name)" fill="currentColor" :size="14" />
          </button>
          <button
            v-if="view === 2"
            class="remove-history"
            title="删除观看记录"
            :aria-label="'删除「' + full(c.name) + '」的观看记录'"
            @click="removeHistory(c.name)"
          >
            <Trash2 :size="16" />
          </button>
        </div>
        <p class="empty" v-if="!shown.length">
          {{
            !channels.length && state.updating.length
              ? '正在同步频道…'
              : view === 1
                ? '暂无匹配的收藏'
                : view === 2
                  ? '暂无匹配的观看记录'
                  : '暂无匹配频道'
          }}
        </p>
      </div>
    </aside>
    <section v-if="active" class="viewer">
      <Player
        ref="player"
        :channel="active"
        @playing="save"
        @channel="switchBy"
        :channels="shown"
        @choose="selected = $event"
      />
      <div class="meta">
        <h1>{{ full(active.name) }}</h1>
        <button
          class="heart"
          :class="{ teal: favorites.includes(active.name) }"
          @click="favorite(active.name)"
          :title="favorites.includes(active.name) ? '取消收藏' : '收藏频道'"
        >
          <Heart :size="20" :fill="favorites.includes(active.name) ? 'currentColor' : 'none'" />
        </button>
        <div class="skip">
          <button title="上一频道" @click="switchBy(-1)"><ChevronLeft :size="18" /></button
          ><button title="下一频道" @click="switchBy(1)"><ChevronRight :size="18" /></button>
        </div>
      </div>
      <section class="guide">
        <div class="row">
          <h2><CalendarDays :size="19" />节目单</h2>
          <button class="sub" v-if="guide.length" @click="schedule?.showModal()">
            全部节目 <ChevronRight :size="16" />
          </button>
        </div>
        <div class="upcoming" v-if="upcoming.length">
          <article v-for="p in upcoming" :key="p.start" :class="{ on: p.start <= now }">
            <span>{{ time(p.start) }} – {{ time(p.end) }} <b v-if="p.start <= now">正在播出</b></span>
            <strong :title="p.title">{{ p.title }}</strong>
            <div
              v-if="p.start <= now"
              class="progress"
              :style="{ width: (100 * (now - p.start)) / (p.end - p.start) + '%' }"
            ></div>
          </article>
        </div>
        <p v-else class="sub">该频道暂无节目单</p>
      </section>
    </section>
    <section v-else class="empty wait">
      <Radio :size="40" />{{
        state.updating.length || state.pending
          ? '正在采集并检测直播线路…'
          : '暂无频道，请在管理后台添加直播源'
      }}
    </section>
  </main>
  <dialog ref="schedule" class="guide-dialog" aria-label="节目单" @click.self="schedule?.close()">
    <div class="dialog">
      <div class="row">
        <h2>{{ selected }} · 节目单</h2>
        <button aria-label="关闭节目单" @click="schedule?.close()"><X :size="20" /></button>
      </div>
      <div class="schedule">
        <p v-for="p in guide" :key="p.start" :class="{ teal: p.start <= now && p.end > now }">
          {{ new Date(p.start).getDate() }} 日　{{ time(p.start) }}　{{ p.title }}
        </p>
      </div>
    </div>
  </dialog>
</template>
