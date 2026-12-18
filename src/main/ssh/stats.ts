import type { RemoteStats } from '../../shared/ssh.ts'

// The figures and their sources (/proc counters sampled twice, loopback excluded) follow
// t8y2/motty (Apache-2.0): internal/remotestats/stats.go, reduced to one read-only command per reading.
const LINUX = `echo "@host $(uname -n)"
echo "@uptime $(cat /proc/uptime)"
echo "@load $(cat /proc/loadavg)"
echo "@cores $(grep -c ^processor /proc/cpuinfo)"
sample() { echo "@cpu$1 $(head -n 1 /proc/stat)"; echo "@net$1 $(awk -F: 'NR>2 && $1 !~ /^ *lo$/ { split($2, f, " "); r += f[1]; s += f[9] } END { printf "%.0f %.0f", r, s }' /proc/net/dev)"; }
sample 1; sleep 1; sample 2
grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached|SwapTotal|SwapFree):' /proc/meminfo | sed 's/^/@mem /'
`
const DARWIN = `echo "@host $(uname -n)"
echo "@boot $(sysctl -n kern.boottime | sed 's/.*{ sec = \\([0-9]*\\).*/\\1/') $(date +%s)"
echo "@load $(sysctl -n vm.loadavg | tr -d '{}')"
echo "@cores $(sysctl -n hw.ncpu)"
echo "@memtotal $(sysctl -n hw.memsize)"
echo "@pagesize $(sysctl -n hw.pagesize)"
vm_stat | sed 's/^/@vm /'
echo "@swap $(sysctl -n vm.swapusage)"
echo "@top $(top -l 2 -n 0 -s 1 | grep 'CPU usage' | tail -n 1)"
`
const COMMON = `df -Pk 2>/dev/null | awk 'NR>1 { printf "@disk %s %s", $2, $3; for (i = 6; i <= NF; i++) printf " %s", $i; print "" }'
ps -eo pid=,user=,pcpu=,pmem=,comm= 2>/dev/null | sort -k3 -nr | head -n 8 | sed 's/^ */@ps /'
`
/** Prints labelled lines; nothing is written on the server. */
export const STATS_COMMAND = "sh -c 'LC_ALL=C; export LC_ALL; s=$(uname -s); echo \"@system $s\"; case \"$s\" in Linux) " + quote(LINUX) + ' ;; Darwin) ' + quote(DARWIN) + ' ;; *) exit 3 ;; esac\n' + quote(COMMON) + "'"
function quote(script: string) { return script.replace(/'/g, "'\\''") }

const HIDDEN_MOUNTS = /^\/(?:dev|proc|sys|run|snap|System\/Volumes\/(?!Data$)|private\/var\/vm|var\/lib\/docker|boot\/efi)(?:\/|$)/
const number = (value: string | undefined) => { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : 0 }
export function parseStats(output: string, now = Date.now()): RemoteStats {
  const lines = output.split('\n').flatMap(line => { const match = /^@(\w+) ?(.*)$/.exec(line.trimEnd()); return match ? [{ key: match[1], value: match[2].trim() }] : [] })
  const value = (key: string) => lines.find(line => line.key === key)?.value || ''
  const words = (key: string) => value(key).split(/\s+/).filter(Boolean)
  const system = value('system')
  if (!system) throw new Error('无法读取服务器状态。 / This server does not report its status.')
  const stats: RemoteStats = { system, hostname: value('host'), uptime: 0, load: words('load').slice(0, 3).map(number), cores: number(value('cores')), cpu: null,
    memoryTotal: 0, memoryUsed: 0, swapTotal: 0, swapUsed: 0, disks: [], receiveRate: null, sendRate: null, processes: [], sampledAt: now }
  if (system === 'Darwin') {
    const [boot, current] = words('boot').map(number)
    stats.uptime = boot && current ? current - boot : 0
    stats.memoryTotal = number(value('memtotal'))
    const page = number(value('pagesize')) || 4096
    const pages = (name: string) => number(lines.find(line => line.key === 'vm' && line.value.startsWith(name))?.value.match(/(\d+)\.?$/)?.[1])
    stats.memoryUsed = (pages('Pages active') + pages('Pages wired down') + pages('Pages occupied by compressor')) * page
    const swap = /total = ([\d.]+)M\s+used = ([\d.]+)M/.exec(value('swap'))
    if (swap) { stats.swapTotal = number(swap[1]) * 1048576; stats.swapUsed = number(swap[2]) * 1048576 }
    const idle = /([\d.]+)% idle/.exec(value('top'))
    stats.cpu = idle ? Math.max(0, 100 - number(idle[1])) : null
  } else {
    stats.uptime = number(words('uptime')[0])
    const memory = (name: string) => number(lines.find(line => line.key === 'mem' && line.value.startsWith(name + ':'))?.value.split(/\s+/)[1]) * 1024
    stats.memoryTotal = memory('MemTotal')
    // MemAvailable is missing before Linux 3.14.
    stats.memoryUsed = stats.memoryTotal - (memory('MemAvailable') || memory('MemFree') + memory('Buffers') + memory('Cached'))
    stats.swapTotal = memory('SwapTotal'); stats.swapUsed = stats.swapTotal - memory('SwapFree')
    const counters = (key: string) => { const fields = words(key).slice(1, 9).map(number); const total = fields.reduce((sum, field) => sum + field, 0); return { total, idle: (fields[3] || 0) + (fields[4] || 0) } }
    const first = counters('cpu1'), second = counters('cpu2'), elapsed = second.total - first.total
    if (elapsed > 0) stats.cpu = Math.min(100, Math.max(0, 100 * (1 - (second.idle - first.idle) / elapsed)))
    const before = words('net1').map(number), after = words('net2').map(number)
    if (before.length === 2 && after.length === 2) { stats.receiveRate = Math.max(0, after[0] - before[0]); stats.sendRate = Math.max(0, after[1] - before[1]) }
  }
  const seen = new Set<string>()
  stats.disks = lines.filter(line => line.key === 'disk').flatMap(line => {
    const [total, used, ...mount] = line.value.split(/\s+/)
    const name = mount.join(' ')
    if (!name.startsWith('/') || HIDDEN_MOUNTS.test(name) || number(total) <= 0 || seen.has(total + ':' + used)) return []
    seen.add(total + ':' + used)
    return [{ mount: name, total: number(total) * 1024, used: number(used) * 1024 }]
  }).slice(0, 8)
  stats.processes = lines.filter(line => line.key === 'ps').flatMap(line => {
    const [pid, user, cpu, memory, ...command] = line.value.split(/\s+/)
    return Number.isInteger(Number(pid)) && command.length ? [{ pid: Number(pid), user, cpu: number(cpu), memory: number(memory), command: command.join(' ').slice(0, 120) }] : []
  })
  return stats
}
