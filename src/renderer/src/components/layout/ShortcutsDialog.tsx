import { useTranslation } from 'react-i18next'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { dialogOpen, shortcutLabel, useShortcutHelp, useShortcuts } from '@/lib/shortcuts'
import { useGuardedNavigate } from './navigationGuard'

/** Every keyboard shortcut in one list; the page shortcuts are registered where they act (see useShortcuts). */
const GROUPS: Array<{ key: string; items: Array<[keys: string, action: string]> }> = [
  { key: 'global', items: [['Mod+/', 'help'], ['Mod+,', 'settings']] },
  { key: 'assistant', items: [['Alt+1', 'chatView'], ['Alt+2', 'workView'], ['Alt+3', 'terminalView'], ['F11', 'focus']] },
  { key: 'chat', items: [['Mod+N', 'newChat'], ['Mod+H', 'history'], ['Escape', 'stop'], ['Enter', 'send'], ['Shift+Enter', 'newLine'], ['Mod+V', 'paste']] },
  { key: 'terminal', items: [['Alt+Shift+=', 'splitRight'], ['Alt+Shift+-', 'splitDown'], ['Alt+←↑→↓', 'pane'], ['Mod+Shift+C', 'copy'], ['Mod+Shift+T', 'reopenTerminal']] },
]

export function ShortcutsDialog() {
  const { t } = useTranslation()
  const { open, setOpen } = useShortcutHelp()
  const navigate = useGuardedNavigate()
  useShortcuts(true, [
    // The list is itself a dialog: the key closes it again, but does not open it over another dialog.
    { keys: 'Mod+/', inTerminal: true, inDialog: true, when: () => useShortcutHelp.getState().open || !dialogOpen(), run: () => setOpen(!useShortcutHelp.getState().open) },
    { keys: 'Mod+,', run: () => navigate('/settings') },
  ])
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogContent className="max-h-[85vh] max-w-lg overflow-y-auto">
      <DialogHeader><DialogTitle>{t('shortcuts.title')}</DialogTitle><DialogDescription>{t('shortcuts.description')}</DialogDescription></DialogHeader>
      <div className="grid gap-4">
        {GROUPS.map(group => <section key={group.key} aria-labelledby={'shortcuts-' + group.key}>
          <h3 id={'shortcuts-' + group.key} className="mb-1.5 text-xs font-semibold text-muted-foreground">{t('shortcuts.group.' + group.key)}</h3>
          <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 text-sm">
            {group.items.map(([keys, action]) => <div key={action} className="contents">
              <dt>{t('shortcuts.action.' + action)}</dt>
              <dd className="text-right"><kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-xs">{shortcutLabel(keys)}</kbd></dd>
            </div>)}
          </dl>
        </section>)}
      </div>
    </DialogContent>
  </Dialog>
}
