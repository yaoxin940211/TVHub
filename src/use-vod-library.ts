import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { type Film, read, save, historyList, request } from './vod-client'
import { adultTabName, type VodPageResult } from './shared/vod'

export function emptyLibraryMessage(state: {
  busy: boolean
  syncing: boolean
  category: string
  q: string
  view: number
}) {
  if (state.busy) return '正在加载片库…'
  if (state.category === adultTabName) return '里番暂无匹配影片'
  if (state.q)
    return state.syncing
      ? '本地暂无匹配影片。片库正在同步，结果会自动刷新。'
      : '本地暂无匹配影片，可在管理后台按片名补采'
  if (state.view) return '这里暂时没有影片'
  return state.syncing ? '片库同步中，影片入库后会自动显示' : '暂无片目，请检查点播源'
}

export function useVodLibrary(props: { view: number }, params: URLSearchParams, film: string | null) {
  const normal = ['全部', '电影', '电视剧', '综艺', '动漫', '纪录片', '短剧']
  const adultTab = ref(false)
  const categories = computed(() => (adultTab.value ? [...normal, adultTabName] : normal))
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
      category.value !== adultTabName &&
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
    return (first ? [first, ...candidates.filter((item) => item.film !== first.film)] : candidates).slice(
      0,
      5,
    )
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
  let current: AbortController | undefined
  async function load(background = false) {
    const key = ++seq
    window.clearTimeout(refreshTimer)
    current?.abort()
    const controller = new AbortController()
    current = controller
    const timeout = window.setTimeout(() => controller.abort(), 20000)
    busy.value = !background
    error.value = ''
    try {
      const p = new URLSearchParams(query.value)
      if (props.view) p.set('ids', ids.value.join(',') || 'none')
      if (!background) window.history.replaceState(null, '', back.value)
      const data = await request<VodPageResult>('/api/vod?' + p, controller.signal)
      if (seq !== key) return
      adultTab.value = data.adultTab
      if (!adultTab.value && category.value === adultTabName) {
        category.value = '全部'
        return
      }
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
              if (key !== seq) return
              if (!movies.value.length)
                movies.value = result.featuredMovies?.length ? result.featuredMovies : result.items
              if (!feature.value) feature.value = result.feature
            })
            .catch(() => {})
        }
      }
      years.value = data.years
      areas.value = data.areas
      if (data.syncing) refreshTimer = window.setTimeout(() => load(true), items.value.length ? 15000 : 6000)
    } catch (e: any) {
      if (key === seq) error.value = controller.signal.aborted ? '片库请求超时，请稍后重试' : e.message
    } finally {
      window.clearTimeout(timeout)
      if (current === controller) current = undefined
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
  watch([category, sort, year, area], ([next], [prev]) => {
    if (next !== prev && (prev === adultTabName || next === adultTabName)) {
      // Clear the previous list before rendering the other tab, even on a slow network.
      seq++
      window.clearTimeout(refreshTimer)
      items.value = []
      movies.value = []
      feature.value = undefined
      total.value = 0
      pages.value = 1
      busy.value = true
      error.value = ''
      year.value = area.value = ''
      years.value = []
      areas.value = []
      if (prev === adultTabName) draft.value = q.value = ''
    }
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
  onBeforeUnmount(() => {
    seq++
    current?.abort()
    clearTimeout(timer)
    clearTimeout(refreshTimer)
  })
  return {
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
  }
}
