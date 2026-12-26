import { ref, shallowRef, computed, onMounted, onBeforeUnmount } from 'vue'
import type { Config, Job, Queue, State } from './shared/downloads'
import { size, transfers } from './transfer-client'

export function useDownloadQueue() {
  const states = {
    queued: '排队中',
    downloading: '下载中',
    merging: '合并校验中',
    waiting: '等待重试',
    paused: '已暂停',
    failed: '失败',
    done: '已完成',
  } satisfies Record<State, string>
  const data = shallowRef<Queue>(),
    busy = ref(false),
    error = ref(''),
    config = ref<Config>(),
    editing = ref(false)
  const filters = ['全部', '进行中', '等待中', '已完成', '失败']
  const filter = ref(0),
    text = ref(''),
    selected = ref<string[]>([]),
    current = ref(0),
    speeds = ref<number[]>([])
  const jobs = computed(() => data.value?.jobs || [])
  const groups = [
    Object.keys(states),
    ['downloading', 'merging'],
    ['queued', 'waiting', 'paused'],
    ['done'],
    ['failed'],
  ]
  const results = computed(() =>
    jobs.value.filter((j) => j.title.toLowerCase().includes(text.value.trim().toLowerCase())),
  )
  const counts = computed(() => groups.map((g) => results.value.filter((j) => g.includes(j.state)).length))
  const visible = computed(() => results.value.filter((j) => groups[filter.value].includes(j.state)))
  const count = 40
  const pages = computed(() => Math.max(1, Math.ceil(visible.value.length / count)))
  const offset = computed(() => Math.min(current.value, pages.value - 1))
  const rows = computed(() => visible.value.slice(offset.value * count, (offset.value + 1) * count))
  const queued = computed(() => jobs.value.filter((j) => j.state === 'queued'))
  const stats = computed(() => data.value?.stats)
  const rateLabel = computed(() => {
    const s = stats.value
    if (!s?.rateKB) return '不限速'
    return (s.autoLimited ? '卡顿降速 ' : '限速 ') + size(s.rateKB * 1024) + '/s'
  })
  const speed = computed(() => stats.value?.speed ?? jobs.value.reduce((n, j) => n + j.speed, 0))
  const checked = computed(
    () => rows.value.length > 0 && rows.value.every((j) => selected.value.includes(j.id)),
  )
  const followList = computed(() => data.value?.follows || [])
  let timer = 0,
    controller: AbortController | undefined,
    stamp = 0
  async function refresh(body?: object) {
    if (busy.value) return
    clearTimeout(timer)
    controller?.abort()
    controller = new AbortController()
    const signal = controller.signal
    busy.value = !!body
    if (body) error.value = ''
    try {
      const result = await transfers(body, signal)
      if (signal.aborted) return
      data.value = result
      if (!body && error.value.startsWith('读取失败')) error.value = ''
      if (result.settings && !editing.value) config.value = { ...result.settings }
      if (Date.now() - stamp > 900) {
        speeds.value = [...speeds.value.slice(-59), speed.value]
        stamp = Date.now()
      }
      if (body) {
        selected.value = []
        if ('action' in body && body.action === 'settings') editing.value = false
      }
    } catch (e: any) {
      if (!signal.aborted) error.value = body ? e.message : '读取失败，' + e.message
    } finally {
      if (!signal.aborted) {
        busy.value = false
        if (!document.hidden)
          timer = window.setTimeout(
            () => refresh(),
            jobs.value.some((j) => ['downloading', 'merging', 'queued', 'waiting'].includes(j.state))
              ? 1500
              : 6500,
          )
      }
    }
  }
  function visibility() {
    if (!document.hidden) void refresh()
    else clearTimeout(timer)
  }
  onMounted(() => {
    void refresh()
    document.addEventListener('visibilitychange', visibility)
  })
  onBeforeUnmount(() => {
    controller?.abort()
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', visibility)
  })
  function retry() {
    error.value = ''
    void refresh()
  }
  function editSettings() {
    editing.value = !editing.value
    if (data.value?.settings) config.value = { ...data.value.settings }
  }
  function switchPage(i: number) {
    current.value = i
    selected.value = []
  }
  function choose(i: number) {
    filter.value = i
    switchPage(0)
  }
  function operate(action: string, job?: Job) {
    const targets = job ? [job] : jobs.value.filter((j) => selected.value.includes(j.id))
    if (!targets.length) return
    if (
      action === 'remove' &&
      !confirm(
        '移除选中的 ' + targets.length + ' 条记录？未完成任务的临时分片将被清除，已保存的 MP4 文件会保留。',
      )
    )
      return
    let value: number | undefined
    if (action === 'limit') {
      const kb = prompt('任务限速（KB/s），填 0 取消单独限速', String(job?.limitKB || 0))
      if (kb === null) return
      value = Number(kb)
    }
    void refresh({ action, ...(job ? { id: job.id } : { ids: targets.map((j) => j.id) }), value })
  }
  return {
    states,
    data,
    busy,
    error,
    config,
    editing,
    filters,
    filter,
    text,
    selected,
    speeds,
    jobs,
    counts,
    pages,
    offset,
    rows,
    queued,
    stats,
    rateLabel,
    speed,
    checked,
    followList,
    refresh,
    retry,
    editSettings,
    switchPage,
    choose,
    operate,
  }
}
