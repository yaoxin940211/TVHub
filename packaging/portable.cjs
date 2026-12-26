const fs = require('node:fs')
const path = require('node:path')
process.chdir(path.resolve(__dirname, '..'))
if (
  !['runtime/ffprobe.exe', 'runtime/ffmpeg.exe', 'runtime/catalog-worker.cjs', 'dist/index.html'].every(
    (file) => fs.existsSync(file),
  )
)
  throw Error('文件不完整，请解压整个 TVHub 文件夹后再启动。')
const port = Number(process.env.PORT)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('请将 PORT 设置为 1 至 65535 的整数。')
fs.mkdirSync('data', { recursive: true })
if (fs.existsSync('seed.db') && !fs.existsSync('data/tvhub.db')) {
  if (fs.existsSync('data/tvhub.db-wal') || fs.existsSync('data/tvhub.db-shm'))
    throw Error('发现未配对的旧数据库文件，请解压到一个新目录。')
  fs.renameSync('seed.db', 'data/tvhub.db')
}
require('../src/server.ts')
