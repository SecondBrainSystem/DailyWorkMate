import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { RemoteStats, SshHostView } from '@shared/ssh'
import { fileSize } from '@/lib/fileFormat'

const INTERVAL = 5000, SAMPLES = 60
interface Sample { cpu: number; memory: number }
/** CPU, memory, disks, network and the busiest processes of one server, while the panel is open. */
export function MonitorSection({ host, visible }: { host: SshHostView; visible: boolean }) {
  const { t } = useTranslation()
  const [stats, setStats] = useState<RemoteStats | null>(null), [error, setError] = useState('')
  const [history, setHistory] = useState<Sample[]>([])
  useEffect(() => { setStats(null); setHistory([]); setError('') }, [host.id])
  const failed = !!error
  useEffect(() => {
    // After a failure the next try is the user's, or a password would be asked for again and again.
    if (!visible || failed) return
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const next = await window.electronAPI.ssh.stats(host.id)
        if (stopped) return
        setStats(next)
        setHistory(current => [...current, { cpu: next.cpu ?? 0, memory: next.memoryTotal ? next.memoryUsed / next.memoryTotal * 100 : 0 }].slice(-SAMPLES))
        timer = setTimeout(() => void poll(), INTERVAL)
      } catch (reason) { if (!stopped) setError(reason instanceof Error ? reason.message : String(reason)) }
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [host.id, visible, failed])
  const uptime = (seconds: number) => {
    const days = Math.floor(seconds / 86400), hours = Math.floor(seconds % 86400 / 3600), minutes = Math.floor(seconds % 3600 / 60)
    return (days ? t('remote.monitor.days', { count: days }) + ' ' : '') + hours + ':' + String(minutes).padStart(2, '0')
  }
  const line = (key: keyof Sample) => history.map((item, index) => (100 - (history.length - 1 - index) * 100 / (SAMPLES - 1)).toFixed(1) + ',' + (29 - item[key] * 0.28).toFixed(1)).join(' ')
  return <div className="terminal-side-body">
    {error && <><p className="terminal-side-error" role="alert">{error}</p><div className="terminal-side-actions"><button type="button" className="is-primary" onClick={() => setError('')}>{t('remote.monitor.retry')}</button></div></>}
    {!stats && !error && <p className="terminal-side-note" role="status">{t('remote.monitor.loading')}</p>}
    {stats && <>
      <p className="terminal-side-note"><strong>{stats.hostname}</strong> · {stats.system} · {t('remote.monitor.uptime')} {uptime(stats.uptime)}</p>
      <Meter label="CPU" used={stats.cpu ?? 0} total={100} detail={(stats.cpu === null ? '—' : Math.round(stats.cpu) + '%') + ' · ' + t('remote.monitor.cores', { count: stats.cores }) + ' · ' + stats.load.map(value => value.toFixed(2)).join(' ')} />
      <Meter label={t('remote.monitor.memory')} used={stats.memoryUsed} total={stats.memoryTotal} detail={fileSize(stats.memoryUsed) + ' / ' + fileSize(stats.memoryTotal)} />
      {history.length > 1 && <figure className="terminal-sparkline"><svg viewBox="0 0 100 30" preserveAspectRatio="none" role="img" aria-label={t('remote.monitor.chart')}><polyline points={line('cpu')} className="is-cpu" /><polyline points={line('memory')} className="is-memory" /></svg>
        <figcaption><span className="is-cpu">CPU</span><span className="is-memory">{t('remote.monitor.memory')}</span></figcaption></figure>}
      {stats.swapTotal > 0 && <Meter label={t('remote.monitor.swap')} used={stats.swapUsed} total={stats.swapTotal} detail={fileSize(stats.swapUsed) + ' / ' + fileSize(stats.swapTotal)} />}
      {(stats.receiveRate !== null || stats.sendRate !== null) && <p className="terminal-side-note">{t('remote.monitor.network')} · ↓ {fileSize(stats.receiveRate ?? 0)}/s · ↑ {fileSize(stats.sendRate ?? 0)}/s</p>}
      <h4>{t('remote.monitor.disks')}</h4>
      {stats.disks.map(disk => <Meter key={disk.mount} label={disk.mount} used={disk.used} total={disk.total} detail={fileSize(disk.used) + ' / ' + fileSize(disk.total)} />)}
      <h4>{t('remote.monitor.processes')}</h4>
      <table className="terminal-processes"><thead><tr><th scope="col">PID</th><th scope="col">{t('remote.monitor.command')}</th><th scope="col">CPU</th><th scope="col">{t('remote.monitor.memory')}</th></tr></thead>
        <tbody>{stats.processes.map(process => <tr key={process.pid}><td>{process.pid}</td><td title={process.user + ' · ' + process.command}>{process.command}</td><td>{process.cpu.toFixed(1)}%</td><td>{process.memory.toFixed(1)}%</td></tr>)}</tbody></table>
    </>}
  </div>
}

function Meter({ label, used, total, detail }: { label: string; used: number; total: number; detail: string }) {
  const percent = total ? Math.min(100, used / total * 100) : 0
  return <div className="terminal-meter"><span title={label}>{label}</span><small>{detail}</small>
    <i role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)} data-level={percent >= 90 ? 'high' : percent >= 75 ? 'medium' : 'low'}><b style={{ width: percent + '%' }} /></i></div>
}
