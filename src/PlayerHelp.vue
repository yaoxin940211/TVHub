<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { X } from '@lucide/vue'

const props = defineProps<{ live: boolean; hasList: boolean }>()
const emit = defineEmits<{ close: [] }>()
const close = ref<HTMLButtonElement>()
const items = [
  ['播放或暂停', '空格 / K / 确定'],
  ['音量增减 5%', '↑ ↓'],
  ['静音或恢复', 'M'],
  [props.live ? '上一台 / 下一台' : '后退 / 前进 10 秒', '← →'],
  [props.live ? '翻页切台' : '减速 / 加速', props.live ? 'PgUp / PgDn' : '[ ]'],
  ...(!props.live
    ? [
        ['快退 / 快进 10 秒', 'J / L'],
        ['跳至 0% – 90%', '0 – 9'],
      ]
    : []),
  ['全屏 / 网页全屏', 'F / W'],
  ['退出全屏', 'Esc'],
  ...(props.hasList ? [[props.live ? '频道列表' : '选集', 'P']] : []),
  ['操作说明', '?'],
]
onMounted(() => close.value?.focus({ preventScroll: true }))
</script>

<template>
  <div class="backdrop" @click.self="emit('close')">
    <section
      class="help"
      role="dialog"
      aria-modal="true"
      aria-label="操作说明"
      @keydown.tab.prevent
      @keydown.esc.stop.prevent="emit('close')"
    >
      <div class="row">
        <strong>操作说明</strong>
        <button ref="close" aria-label="关闭操作说明" @click="emit('close')"><X :size="19" /></button>
      </div>
      <p class="touch">
        轻触画面显示或隐藏控制栏，双击中央播放或暂停。{{
          live ? '' : '双击两侧跳转 10 秒，横滑预览进度，松开跳转。'
        }}全屏上下滑动调节音量，部分设备需用实体音量键。
      </p>
      <div class="items">
        <div v-for="[label, keys] in items" :key="label">
          {{ label }}<kbd>{{ keys }}</kbd>
        </div>
      </div>
      <p>鼠标单击画面播放或暂停，双击切换全屏。在音量条或全屏画面上滚动调节音量。</p>
    </section>
  </div>
</template>

<style scoped>
.backdrop {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: grid;
  place-items: center;
  background: #0007;
}
.help {
  display: flex;
  flex-direction: column;
  width: min(520px, 96%);
  max-height: 95%;
  overflow: auto;
  overscroll-behavior: contain;
  background: #10151bf5;
  color: #fff;
  padding: 0 20px 16px;
  border-radius: 14px;
  border: 1px solid #ffffff30;
}
.help > * {
  flex: none;
}
.touch {
  order: 1;
}
@media (pointer: coarse) {
  .touch {
    order: 0;
    margin-bottom: 10px;
  }
}
.row {
  position: sticky;
  top: 0;
  background: #10151b;
  justify-content: space-between;
  font-size: 16px;
}
button {
  width: 42px;
  height: 42px;
  margin-right: -12px;
}
.items {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 194px), 1fr));
  gap: 9px 26px;
  font-size: 13px;
  margin: 6px 0 14px;
}
.items div {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}
kbd {
  color: var(--accent);
  font: inherit;
  background: #ffffff0d;
  padding: 2px 6px;
  border-radius: 4px;
}
p {
  font-size: 13px;
  margin: 5px 0 0;
  color: #c4ceda;
  line-height: 1.6;
}
</style>
