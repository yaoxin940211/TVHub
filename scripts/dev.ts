import { once } from 'node:events'
import { listenOnLoopback } from '../test/helpers/listen.ts'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createVite } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createService } from '../src/app.ts'
import { openDatabase } from '../src/database.ts'
import { db } from '../src/library.ts'
import { closeCatalog } from '../src/catalog.ts'
import { closeRuntime } from '../src/runtime.ts'
import { useOfflineSource } from '../src/network.ts'
import { generateMedia } from '../test/helpers/media.ts'
import { seedLibrary, seedQueue } from '../test/helpers/seed.ts'

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const automation = process.argv.includes('--ui') && !!process.send
const port = automation ? 0 : Number(process.env.TVHUB_DEV_PORT || 3100)
if (!Number.isInteger(port) || port < (automation ? 0 : 1) || port > 65535) throw Error('开发端口无效')
const base = join(root, '.dev')
mkdirSync(base, { recursive: true })
if (realpathSync(base) !== base) throw Error('请使用独立的 .dev 目录')
const work = mkdtempSync(join(base, 'run-'))
process.chdir(work)
process.env.TVHUB_OFFLINE = '1'
process.env.TVHUB_AUTO_UPDATE = '0'
delete process.env.TVHUB_DOWNLOAD_DIRS
delete process.env.TVHUB_PUBLIC_HOST
useOfflineSource(generateMedia())
const seed = openDatabase('data/tvhub.db', { defaults: false })
try {
  await seedLibrary(seed)
  seedQueue(seed)
} finally {
  seed.close()
}

const { app, server, downloads } = createService(port, true, true)
const vite = await createVite({
  root,
  configFile: false,
  envDir: false,
  plugins: [vue()],
  cacheDir: join(work, 'vite'),
  server: {
    middlewareMode: true,
    hmr: { server },
    cors: false,
    watch: {
      ignored: [
        '**/.dev/**',
        '**/data/**',
        '**/downloads/**',
        '**/release/**',
        '**/runtime/**',
        '**/.check/**',
      ],
    },
    fs: {
      strict: true,
      allow: ['src', 'public', 'node_modules', 'index.html']
        .map((name) => join(root, name))
        .concat(join(work, 'vite')),
    },
  },
})
// Do not let Vite's SPA fallback turn unknown APIs and private paths into 200 responses.
app.use('/api', (_req, res) => res.status(404).json({ error: '接口不存在' }))
app.use(['/data', '/downloads', '/.git', '/runtime', '/release'], (_req, res) => res.sendStatus(404))
app.use(vite.middlewares)
if (automation) await listenOnLoopback(server)
else {
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
}
const address = server.address()
if (!address || typeof address === 'string') throw Error('找不到开发端口')
const url = 'http://127.0.0.1:' + address.port
console.log(
  'TVHub 离线开发 · ' + url + '\n本次目录 ' + work + '\n管理密码见本次目录的 data/initial-admin.txt',
)
if (automation) process.send?.({ url, work })
let closing = false
async function close() {
  if (closing) return
  closing = true
  server.close()
  server.closeAllConnections()
  await vite.close()
  await closeCatalog()
  closeRuntime()
  downloads.close()
  db.close()
  process.chdir(root)
  process.exit(0)
}
process.on('SIGINT', close)
process.on('SIGTERM', close)
process.on('disconnect', close)
process.on('message', (m) => {
  if (m === 'stop') void close()
})
