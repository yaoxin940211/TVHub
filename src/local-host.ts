import ipaddr from 'ipaddr.js'

export function clientAccess(
  host: string | undefined,
  remote: string,
  destination: string | undefined,
  interfaces: { address: string; cidr: string | null }[],
) {
  const name = host?.toLowerCase()
  if (!name) return
  if (remote === '127.0.0.1' && ['localhost', '127.0.0.1', 'tvhub.home'].includes(name)) return 'local'
  const peer = ipaddr.process(remote)
  if (name === 'tvhub.home') {
    // Each client forwards its own loopback port to the server's LAN address.
    const cidr = interfaces.find((entry) => entry.address === destination)?.cidr
    if (cidr && peer.range() === 'private' && peer.match(ipaddr.IPv4.parseCIDR(cidr))) return 'lan'
    return
  }
  if (interfaces.some((entry) => entry.address === name) && ['private', 'loopback'].includes(peer.range()))
    return 'lan'
}
