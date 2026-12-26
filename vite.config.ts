import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants, gzip } from 'node:zlib'

const brotli = promisify(brotliCompress)
const compress = promisify(gzip)

export default defineConfig({
  plugins: [
    vue(),
    {
      name: 'tvhub-compress-assets',
      apply: 'build',
      async writeBundle(options, bundle) {
        const dir = options.dir
        if (!dir) return
        await Promise.all(
          Object.keys(bundle)
            .filter((name) => /\.(?:css|js)$/.test(name))
            .map(async (name) => {
              const path = join(dir, name)
              const data = await readFile(path)
              if (data.length < 1024) return
              const [br, gz] = await Promise.all([
                brotli(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }),
                compress(data, { level: 9 }),
              ])
              await Promise.all([writeFile(path + '.br', br), writeFile(path + '.gz', gz)])
            }),
        )
      },
    },
  ],
})
