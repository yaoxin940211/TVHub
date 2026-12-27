import { spawn } from 'node:child_process'
import cron from 'node-cron'
import { createService } from './app.ts'
import { syncAll, scheduleChecks } from './library.ts'
import { mediaPorts, outboundPorts } from './outbound-ports.ts'

const port = Number(process.env.PORT || 3000)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('PORT 必须是 1 到 65535 的整数')
const localOnly = process.env.TVHUB_LOCAL_ONLY === '1'
const { server, updates, lan, stores } = createService(port, localOnly)
server.listen(port, localOnly ? '127.0.0.1' : '0.0.0.0', () => {
  const home = 'http://127.0.0.1:' + port
  console.log('TVHub 已启动，按 Ctrl+C 停止服务。')
  if (outboundPorts) console.log('出站 TCP 源端口段  ' + outboundPorts.first + '-' + outboundPorts.last)
  if (mediaPorts) {
    const { primary, fallback } = mediaPorts
    console.log(`媒体双出口  首选 ${primary.first}-${primary.last}  备用 ${fallback.first}-${fallback.last}`)
  }
  console.log('影视点播  ' + home + '/')
  console.log('电视直播  ' + home + '/?view=0')
  console.log('管理后台  ' + home + '/admin')
  console.log('直播订阅  ' + home + '/live.m3u  节目单  ' + home + '/epg.xml')
  console.log('首次观看账号 home，密码见 data/initial-viewer.txt')
  console.log('管理员账号 admin，首次密码见 data/initial-admin.txt')
  if (!localOnly) for (const ip of lan) console.log('局域网    http://' + ip + ':' + port + '/')
  if (process.platform === 'win32' && process.argv.includes('--open')) {
    spawn('rundll32.exe', ['url.dll,FileProtocolHandler', home + '/vod'], {
      windowsHide: true,
      stdio: 'ignore',
    })
      .on('error', () => console.warn('请手动在浏览器中打开观看地址。'))
      .unref()
  }
  if (updates.status.automatic) {
    void updates.check()
    setInterval(updates.check, 24 * 60 * 60 * 1000).unref()
  }
  if (process.env.TVHUB_OFFLINE === '1') return
  stores.syncDue()
  syncAll()
  scheduleChecks()
  cron.schedule('*/10 * * * *', () => {
    stores.syncDue()
    syncAll()
    scheduleChecks()
  })
})
server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EADDRINUSE') throw error
  console.error('端口 ' + port + ' 已被占用，请检查 TVHub 是否已启动，或修改 PORT 后重试。')
  process.exit(1)
})
