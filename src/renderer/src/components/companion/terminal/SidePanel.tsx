import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Activity, ArrowLeftRight, Files, History, Server, SquareTerminal, X, type LucideIcon } from 'lucide-react'
import { useSshStore } from '@/stores/sshStore'
import type { TerminalSnippet } from '@/lib/terminalSnippets'
import type { SshHostView } from '@shared/ssh'
import type { TerminalSession } from '@shared/terminal'
import { FilesSection } from './FilesSection'
import { ForwardsSection } from './ForwardsSection'
import { MonitorSection } from './MonitorSection'
import { ServersSection } from './ServersSection'
import { HistorySection, SnippetsSection } from './SnippetsSection'

export type SideSection = 'servers' | 'files' | 'forwards' | 'monitor' | 'snippets' | 'history'
const SECTIONS: Array<[SideSection, LucideIcon, boolean]> = [['servers', Server, true], ['files', Files, true], ['forwards', ArrowLeftRight, true], ['monitor', Activity, true], ['snippets', SquareTerminal, false], ['history', History, false]]

/** Everything about servers and commands next to the terminals. `section` is undefined while closed. */
export function SidePanel({ section, onSection, visible, active, request, onOpenHost, onSnippet, onCommand }: {
  section: SideSection; onSection: (section?: SideSection) => void; visible: boolean
  /** The selected terminal. */
  active?: TerminalSession
  /** A server chosen elsewhere, e.g. "files" in a terminal's footer; `at` makes repeats count. */
  request?: { hostId: string; at: number }
  /** Opens a terminal on a server, in `folder` when given. */
  onOpenHost: (host: SshHostView, folder?: string) => void; onSnippet: (snippet: TerminalSnippet) => void; onCommand: (command: string) => void
}) {
  const { t } = useTranslation()
  const { available, hosts, loaded } = useSshStore()
  const remote = active?.kind === 'ssh' ? active.profile : undefined
  const [chosen, setChosen] = useState(remote || '')
  // The panel follows the selected terminal's server; a local terminal leaves it where it was.
  useEffect(() => { if (remote) setChosen(remote) }, [remote])
  useEffect(() => { if (request) setChosen(request.hostId) }, [request])
  // A remembered folder chosen under a server: its files open there.
  const [filesAt, setFilesAt] = useState<{ path: string; at: number }>()
  const host = hosts.find(item => item.id === chosen) || hosts.find(item => item.id === remote)
  const sections = SECTIONS.filter(([, , needsSsh]) => available || !needsSsh)
  const current = sections.some(([name]) => name === section) ? section : 'snippets'
  const ready = active?.status === 'running'
  const tabs = useRef<HTMLDivElement>(null)
  const place = remote || 'local', placeName = remote ? hosts.find(item => item.id === remote)?.name || 'SSH' : t('remote.side.local')
  const hostSection = current === 'files' || current === 'forwards' || current === 'monitor'
  return <aside className="terminal-side" aria-label={t('remote.side.label')}>
    <div ref={tabs} className="terminal-side-tabs" role="tablist" aria-label={t('remote.side.label')} onKeyDown={event => {
      const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
      if (!step || event.altKey || (event.target as Element).getAttribute('role') !== 'tab') return
      event.preventDefault(); event.stopPropagation()
      const next = (sections.findIndex(([name]) => name === current) + step + sections.length) % sections.length
      onSection(sections[next][0]); tabs.current?.querySelectorAll<HTMLElement>('[role=tab]')[next]?.focus()
    }}>
      {sections.map(([name, Icon]) => <button key={name} type="button" role="tab" id={'terminal-side-tab-' + name} aria-controls="terminal-side-panel" aria-selected={name === current} tabIndex={name === current ? 0 : -1} aria-label={t('remote.side.' + name)} title={t('remote.side.' + name)} onClick={() => onSection(name)}><Icon size={15} /></button>)}
      <button type="button" className="terminal-side-close" aria-label={t('remote.side.close')} title={t('remote.side.close')} onClick={() => onSection(undefined)}><X size={15} /></button>
    </div>
    <div id="terminal-side-panel" className="terminal-side-panel" role="tabpanel" aria-labelledby={'terminal-side-tab-' + current}>
      <header><h3>{t('remote.side.' + current)}</h3>
        {hostSection && hosts.length > 0 && <select aria-label={t('remote.side.server')} value={host?.id || ''} onChange={event => setChosen(event.target.value)}><option value="" disabled>{t('remote.side.choose')}</option>{hosts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>}</header>
      {current === 'servers' && <ServersSection visible={visible} onOpen={onOpenHost} onFiles={(item, folder) => { setChosen(item.id); if (folder) setFilesAt({ path: folder, at: Date.now() }); onSection('files') }} />}
      {hostSection && !host && loaded && <div className="terminal-side-empty"><Server size={22} aria-hidden="true" /><p>{t(hosts.length ? 'remote.side.chooseHint' : 'remote.servers.empty')}</p>{!hosts.length && <button type="button" className="is-primary" onClick={() => onSection('servers')}>{t('remote.side.servers')}</button>}</div>}
      {current === 'files' && host && <FilesSection key={host.id} host={host} visible={visible} start={filesAt} terminalPath={active?.kind === 'ssh' && active.profile === host.id ? active.directory : undefined} />}
      {current === 'forwards' && host && <ForwardsSection key={host.id} host={host} />}
      {current === 'monitor' && host && <MonitorSection key={host.id} host={host} visible={visible} />}
      {current === 'snippets' && <SnippetsSection visible={visible} ready={ready} onInsert={onSnippet} />}
      {current === 'history' && <HistorySection visible={visible} place={place} placeName={placeName} ready={ready} onInsert={onCommand} />}
    </div>
  </aside>
}
