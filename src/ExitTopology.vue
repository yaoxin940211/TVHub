<script setup lang="ts">
import { computed } from 'vue'
import { Server, Globe, Route, ArrowRight, Waypoints } from '@lucide/vue'
import { routes, type Exit, type ExitPage } from './shared/egress'
import { size } from './transfer-client'

const props = defineProps<{ data: ExitPage; live: boolean }>()
const selected = defineModel<string>({ required: true })
const bytes = computed(() => Object.values(props.data.traffic).reduce((s, n) => s + n, 0))
const count = computed(() => Object.values(props.data.requests).reduce((s, n) => s + n, 0))
const lanes = computed(() => {
  const { ranges, traffic, requests } = props.data
  return (Object.keys(routes) as Exit[])
    .filter((id) => requests[id] || (id === 'default' ? !ranges : ranges))
    .map((id, i, all) => {
      const share = bytes.value ? traffic[id] / bytes.value : 0
      const y = ((i + 0.5) * 100) / all.length
      return {
        id,
        label: routes[id],
        share,
        range: id === 'default' ? '' : ranges?.[id === 'primary' ? 0 : 1],
        path: 'M 0 50 C 44 50 52 ' + y + ' 100 ' + y,
        dim: selected.value && selected.value !== id,
      }
    })
})
</script>
<template>
  <section class="panel topology" aria-label="网络拓扑图">
    <div class="row">
      <h3>网络拓扑</h3>
      <button v-if="selected" @click="selected = ''">显示全部出口</button>
      <span v-else class="sub">点击出口筛选明细</span>
    </div>
    <div class="graph">
      <div class="end">
        <Server :size="24" /><b>TVHub</b><span>{{ size(bytes) }}</span>
      </div>
      <template v-for="side in ['left', 'right']" :key="side">
        <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none" :class="side">
          <g v-for="lane in lanes" :key="lane.id" :data-exit="lane.id" :class="{ dim: lane.dim }">
            <path
              :d="lane.path"
              :stroke-width="1.5 + lane.share * 4"
              :opacity="data.requests[lane.id] ? 0.48 : 0.15"
            />
            <path v-if="live && data.traffic[lane.id]" :d="lane.path" stroke-width="2" class="flow" />
          </g>
        </svg>
      </template>
      <div class="lanes">
        <div v-for="lane in lanes" :key="lane.id">
          <button
            :data-exit="lane.id"
            :aria-pressed="selected === lane.id"
            :class="{ dim: lane.dim }"
            @click="selected = selected === lane.id ? '' : lane.id"
          >
            <span class="name"
              ><component
                :is="lane.id === 'primary' ? ArrowRight : lane.id === 'fallback' ? Waypoints : Route"
                :size="17"
              />{{ lane.label }}</span
            >
            <b>{{ size(data.traffic[lane.id]) }}</b>
            <span class="range">{{ lane.range || (lane.id === 'default' ? '系统路由' : '历史记录') }}</span>
            <span>{{ data.requests[lane.id] }} 次 · {{ (lane.share * 100).toFixed(1) }}%</span>
          </button>
        </div>
      </div>
      <div class="end">
        <Globe :size="24" /><b>上游片源</b><span>{{ count }} 次请求</span>
      </div>
    </div>
  </section>
</template>
<style scoped>
.topology {
  background:
    radial-gradient(#ffffff0c 1px, transparent 1px) center/16px 16px,
    var(--panel);
  padding: 18px 22px;
}
h3 {
  font-size: 16px;
  margin: 0;
}
.row button {
  color: var(--accent);
  font-size: 13px;
}
.graph {
  display: grid;
  align-items: center;
  grid-template-columns: minmax(112px, 1fr) 1.5fr minmax(275px, 2.2fr) 1.5fr minmax(112px, 1fr);
  margin: 8px auto 0;
  max-width: 1020px;
}
.end {
  display: grid;
  justify-items: center;
  gap: 5px;
  background: #1c232e;
  border: 1px solid #334052;
  border-radius: 14px;
  padding: 16px 2px;
  text-align: center;
  font-size: 15px;
}
.end svg {
  color: #b1ccf0;
}
.end span,
.lanes button {
  font-size: 13px;
  color: #b5becb;
}
.left,
.right {
  display: block;
  width: 100%;
  height: 100%;
  min-height: 0;
  align-self: stretch;
  grid-row: 1;
  overflow: visible;
}
.left {
  grid-column: 2;
}
.right {
  grid-column: 4;
  transform: scaleX(-1);
}
.lanes {
  grid-column: 3;
  grid-row: 1;
}
.lanes > div {
  padding: 7px 0;
}
[data-exit='primary'] {
  --ink: var(--accent);
}
[data-exit='fallback'] {
  --ink: #ffb881;
}
[data-exit='default'] {
  --ink: #a6bfe8;
}
path {
  stroke: var(--ink);
  fill: none;
  vector-effect: non-scaling-stroke;
}
.flow {
  stroke-dasharray: 4 20;
  animation: flow 1.6s linear infinite;
}
.right .flow {
  animation-direction: reverse;
}
@keyframes flow {
  to {
    stroke-dashoffset: -24;
  }
}
@media (prefers-reduced-motion: reduce) {
  .flow {
    animation: none;
  }
}
.lanes button {
  width: 100%;
  background: color-mix(in srgb, var(--ink) 7%, #12181e);
  border: 1px solid color-mix(in srgb, var(--ink) 36%, #12181e);
  display: grid;
  grid-template-columns: auto auto;
  justify-content: space-between;
  gap: 4px 6px;
  align-items: center;
  padding: 12px 16px;
  border-radius: 12px;
  text-align: right;
}
.lanes button:hover,
.lanes [aria-pressed='true'] {
  border-color: var(--ink);
}
.name,
.range {
  text-align: left;
}
.name {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--ink);
  font-weight: 600;
  font-size: 15px;
}
.lanes b {
  color: #fff;
  font-size: 17px;
}
.dim {
  opacity: 0.55;
}
@media (max-width: 650px) {
  .topology {
    padding: 13px 10px;
  }
  .graph {
    grid-template-columns: 20% 9% 42% 9% 20%;
  }
  .lanes button {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 8px 1px;
    font-size: 11px;
  }
  .name,
  .lanes b {
    font-size: 13px;
  }
  .end {
    font-size: 12px;
    padding: 12px 1px;
  }
  .end span {
    font-size: 10px;
    overflow-wrap: anywhere;
  }
}
</style>
