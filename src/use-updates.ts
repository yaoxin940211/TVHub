import { ref, onUnmounted } from 'vue'
import type { UpdateStatus } from './shared/admin'

export function useUpdates(api: (action: string, body: object) => Promise<UpdateStatus>) {
  const updates = ref<UpdateStatus>()
  const checking = ref(false)
  const checkError = ref('')
  const showResult = ref(false)
  const local = ref(false)
  const upgradeTarget = ref('')
  const upgradeMessage = ref('')
  const upgradeDone = ref(false)
  let upgradeTimer = 0
  async function upgrade() {
    const target = updates.value?.latest
    if (!target || upgradeTarget.value || checking.value) return
    if (
      !confirm(
        `确认升级到 ${target}？请先备份数据。安装包校验通过后将自动停止并重启服务，播放和下载会中断，管理员需要重新登录。`,
      )
    )
      return
    upgradeTarget.value = target
    upgradeMessage.value = '正在启动升级工具…'
    try {
      await api('upgrade', { version: target })
      upgradeMessage.value = '正在下载并校验安装包，当前服务仍可使用。'
      const deadline = Date.now() + 20 * 60 * 1000
      const poll = async () => {
        try {
          const response = await fetch('/api/status', {
            cache: 'no-store',
            signal: AbortSignal.timeout(4000),
          })
          const data = await response.json()
          if (data.service === 'TVHub' && data.version && !data.upgrading) {
            upgradeMessage.value =
              data.version === target
                ? `升级成功，${target} 已在后台运行。请重新登录。`
                : `升级未完成，当前仍运行 ${data.version}。请检查网络、磁盘空间和文件占用后重试。`
            upgradeDone.value = true
            return
          }
        } catch {
          upgradeMessage.value = '正在等待服务重新连接…'
        }
        if (Date.now() >= deadline) {
          upgradeDone.value = true
          upgradeMessage.value = '等待超时，请在服务电脑上检查 TVHub 是否已启动。'
          return
        }
        upgradeTimer = window.setTimeout(poll, 2000)
      }
      upgradeTimer = window.setTimeout(poll, 1500)
    } catch (e: any) {
      upgradeTarget.value = ''
      checkError.value = e.message
    }
  }
  function reload() {
    location.reload()
  }
  async function checkUpdates() {
    if (checking.value) return
    checking.value = true
    showResult.value = true
    checkError.value = ''
    try {
      updates.value = await api('updates', {})
    } catch (e: any) {
      checkError.value = e.message
    } finally {
      checking.value = false
    }
  }
  onUnmounted(() => clearTimeout(upgradeTimer))
  return {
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
  }
}
