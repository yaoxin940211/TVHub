<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { AudioLines, X, Search } from '@lucide/vue'

const props = defineProps<{
  title: string
  items: { key: string; label: string; detail?: string }[]
  selected?: string
}>()
const emit = defineEmits<{ choose: [key: string]; close: [] }>()
const list = ref<HTMLDivElement>(),
  close = ref<HTMLButtonElement>(),
  query = ref('')
const results = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return props.items
  return props.items.filter((item) => (item.label + ' ' + (item.detail || '')).toLowerCase().includes(q))
})
function move(e: KeyboardEvent) {
  if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return
  const target = e.target as HTMLElement
  const first = list.value?.firstElementChild,
    last = list.value?.lastElementChild
  const inside = list.value?.contains(target)
  if (e.key === 'Tab') {
    if (e.shiftKey && target === close.value) {
      e.preventDefault()
      if (last instanceof HTMLElement) last.focus()
      else list.value?.parentElement?.querySelector('input')?.focus()
    } else if (!e.shiftKey && (target === last || (!last && target.tagName === 'INPUT'))) {
      e.preventDefault()
      close.value?.focus()
    }
    return
  }
  if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return
  e.preventDefault()
  const next =
    e.key === 'ArrowDown'
      ? (inside && target.nextElementSibling) || first
      : (inside && target.previousElementSibling) || last
  if (next instanceof HTMLElement) next.focus()
}
onMounted(() => {
  const active = list.value?.querySelector<HTMLButtonElement>('[aria-current=true]')
  if (active && list.value) {
    list.value.scrollTop = active.offsetTop - (list.value.clientHeight - active.offsetHeight) / 2
    active.focus({ preventScroll: true })
  } else close.value?.focus({ preventScroll: true })
})
</script>

<template>
  <div class="backdrop" @click.self="emit('close')">
    <section
      role="dialog"
      aria-modal="true"
      :aria-label="title"
      @keydown="move"
      @keydown.esc.stop.prevent="emit('close')"
    >
      <div class="row">
        <strong
          >{{ title }} <small>{{ results.length }}</small></strong
        >
        <button ref="close" :aria-label="'关闭' + title" @click="emit('close')"><X :size="20" /></button>
      </div>
      <label v-if="items.length > 12"
        ><Search :size="16" />
        <input type="search" v-model="query" :placeholder="'搜索' + title" :aria-label="'搜索' + title" />
      </label>
      <div class="list" ref="list">
        <button
          v-for="item in results"
          :key="item.key"
          :aria-current="item.key === selected"
          @click="emit('choose', item.key)"
        >
          <span
            >{{ item.label }}<span v-if="item.detail">{{ item.detail }}</span></span
          >
          <AudioLines v-if="item.key === selected" :size="18" />
        </button>
      </div>
      <p v-if="!results.length">没有匹配的内容</p>
    </section>
  </div>
</template>

<style scoped>
.backdrop {
  position: absolute;
  inset: 0;
  z-index: 40;
  background: #0005;
  display: flex;
  justify-content: flex-end;
}
section {
  display: flex;
  flex-direction: column;
  padding: var(--edge, 10px) var(--gap, 14px);
  width: min(340px, 100%);
  background: #0c1017f5;
  box-shadow: -10px 0 30px #0002;
}
.row {
  font-size: 16px;
}
.row button {
  width: 44px;
  height: 44px;
  margin-right: -8px;
}
.list {
  position: relative;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.list button {
  width: 100%;
  min-height: 44px;
  padding: 9px 12px;
  text-align: left;
  justify-content: space-between;
  font-size: 14px;
  border-radius: 8px;
}
.list button:hover {
  background: #ffffff12;
}
.list [aria-current='true'] {
  background: var(--soft);
  color: var(--accent);
}
button > span,
button span span {
  display: block;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
button span span,
p {
  color: #aebdcb;
  font-size: 13px;
}
button:focus-visible {
  outline: 2px solid white;
  outline-offset: -2px;
}
label {
  display: flex;
  align-items: center;
  padding: 0 12px;
  border-radius: 8px;
  margin-bottom: 8px;
  color: #c6c9d3;
  background: #ffffff0f;
}
input {
  flex: 1;
  color: white;
  border: none;
  background: none;
}
label:focus-within {
  outline: 2px solid var(--accent);
}
</style>
