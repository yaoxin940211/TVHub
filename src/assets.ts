import express, { type Express, type Response } from 'express'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'

const compress = promisify(gzip)

// Only public catalog and channel responses go through this function.
// Authentication, cookies, signed media URLs and Range bodies stay separate.
export async function catalogJson(res: Response, data: unknown) {
  const payload = JSON.stringify(data)
  res.type('application/json').vary('Accept-Encoding')
  if (payload.length >= 2048 && res.req.acceptsEncodings('gzip', 'identity') === 'gzip') {
    const body = await compress(payload, { level: 1 }).catch(() => undefined)
    if (body && !res.destroyed) return res.set('Content-Encoding', 'gzip').send(body)
  }
  if (!res.destroyed) return res.send(payload)
}
export function installAssets(app: Express, root = 'dist') {
  // Hashed assets are immutable. HTML must continue to revalidate so
  // refreshing the page picks up a new build immediately.
  app.get(/^\/assets\/[\w.-]+-[\w-]{8}\.(?:js|css)$/, async (req, res, next) => {
    res.vary('Accept-Encoding')
    const encoding = req.headers.range ? 'identity' : req.acceptsEncodings('br', 'gzip', 'identity')
    const file = req.path.slice(1)
    if (!encoding) return res.sendStatus(406)
    if (encoding === 'identity') return next()
    const compressed = file + (encoding === 'br' ? '.br' : '.gz')
    try {
      await access(join(root, compressed))
    } catch {
      return next()
    }
    res.type(file.endsWith('.js') ? 'text/javascript' : 'text/css').set('Content-Encoding', encoding)
    res.sendFile(compressed, { root, immutable: true, maxAge: '1y', acceptRanges: false })
  })
  app.use(
    express.static(root, {
      setHeaders(res, path) {
        if (/-[\w-]{8}\.(?:js|css)$/.test(path))
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
      },
    }),
  )
}
