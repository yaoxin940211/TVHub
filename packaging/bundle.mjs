import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { join } from 'node:path'

export async function bundleServer(runtime, portable) {
  await build({
    entryPoints: [portable ? 'packaging/portable.cjs' : 'src/server.ts'],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    // catalog.ts resolves the bundled worker beside __filename in CommonJS.
    define: {
      'import.meta.url': 'undefined',
      'process.env.TVHUB_BUNDLE': JSON.stringify(portable ? 'portable' : 'server'),
    },
    alias: {
      // node-cron's ESM build reads import.meta.url, unavailable in a CJS bundle.
      'node-cron': createRequire(import.meta.url).resolve('node-cron'),
      // The UMD loader hides its relative requires from esbuild.
      'jsonc-parser': createRequire(import.meta.url).resolve('jsonc-parser/lib/esm/main.js'),
    },
    outfile: join(runtime, 'server.cjs'),
  })
  await build({
    entryPoints: ['src/catalog-worker.ts'],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile: join(runtime, 'catalog-worker.cjs'),
  })
}
