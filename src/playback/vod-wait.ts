export type WaitPhase = 'start' | 'seek' | 'stall'

// 从上一次有效加载进展起计时，同时限制整段等待时间，防止坏源靠零星数据一直续期。
export function vodWaitMs(
  phase: WaitPhase,
  elapsed: number,
  idle: number,
  backup: 'none' | 'possible' | 'ready',
  repeated = false,
) {
  if (phase === 'stall' && backup !== 'none') {
    const limit = backup === 'ready' ? (repeated ? 7000 : 12000) : 18000
    return Math.max(0, Math.min(limit - idle, 30000 - elapsed))
  }
  const limit = backup === 'none' ? 30000 : 24000
  return Math.max(0, Math.min(limit - idle, 55000 - elapsed))
}
