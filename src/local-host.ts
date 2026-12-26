import ipaddr from 'ipaddr.js'

// A published Docker address may differ from the container's own interfaces.
// An explicit Host match grants LAN access only, never loopback privileges.
export function publishedHost(value?: string) {
  if (!value) return
  if (value === 'localhost' || value === '127.0.0.1') return value
  if (ipaddr.IPv4.isValidFourPartDecimal(value) && ipaddr.IPv4.parse(value).range() === 'private')
    return value
  throw Error('TVHUB_PUBLIC_HOST 仅接受私有 IPv4 地址、127.0.0.1 或 localhost')
}

export function clientAccess(
  host: string | undefined,
  remote: string,
  destination: string | undefined,
  interfaces: { address: string; cidr: string | null }[],
  published?: string,
) {
  const name = host?.toLowerCase()
  if (!name) return
  if (remote === '127.0.0.1' && ['localhost', '127.0.0.1', 'tvhub.home'].includes(name)) return 'local'
  const peer = ipaddr.process(remote)
  if (
    published &&
    peer.range() === 'private' &&
    (name === published || (published === '127.0.0.1' && name === 'localhost'))
  )
    return 'lan'
  if (name === 'tvhub.home') {
    // Each client forwards its own loopback port to the server's LAN address.
    const cidr = interfaces.find((entry) => entry.address === destination)?.cidr
    if (cidr && peer.range() === 'private' && peer.match(ipaddr.IPv4.parseCIDR(cidr))) return 'lan'
    return
  }
  if (interfaces.some((entry) => entry.address === name) && ['private', 'loopback'].includes(peer.range()))
    return 'lan'
}
