import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) throw Error('请检查 package.json 中的版本号')
export const tag = 'v' + version
export const output = fileURLToPath(new URL('../release/' + tag, import.meta.url))
