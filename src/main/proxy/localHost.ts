import { isIP } from 'node:net'

/**
 * True when a Host header is one no website can own: an IP address, localhost, a configured listen
 * address, a computer name without dots (http://my-pc:8080), or a name under a suffix that public DNS
 * never serves: .local, .lan, .home.arpa and .internal (containers reach this machine as
 * host.docker.internal or host.containers.internal, and arrive over loopback).
 * Only browsers are at risk and they always send Host, so a request without one is accepted.
 */
export function isLocalHostHeader(header: string, listenHosts: readonly (string | undefined)[] = []): boolean {
  const host = header.trim().toLowerCase().replace(/:\d*$/, '').replace(/^\[([^\]]+)\]$/, '$1').replace(/\.$/, '')
  return !host || isIP(host) !== 0 || !host.includes('.') || /\.(?:localhost|local|lan|home\.arpa|internal)$/.test(host)
    || listenHosts.some(listen => listen?.trim().toLowerCase() === host)
}
