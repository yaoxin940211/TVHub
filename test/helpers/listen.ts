import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type RequestListener, type Server } from 'node:http'

// Windows may assign a browser-blocked port when listen(0) uses a custom dynamic port range.
// Keep the socket bound throughout startup, with no gap between probing and listening.
export async function listenOnLoopback(target: RequestListener | Server) {
  const server = typeof target === 'function' ? createServer(target) : target
  for (let attempt = 0; ; attempt++) {
    server.listen(randomInt(49152, 65536), '127.0.0.1')
    try {
      await once(server, 'listening')
      return server
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (attempt >= 15 || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw error
    }
  }
}
