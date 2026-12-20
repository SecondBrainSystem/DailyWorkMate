import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { parsePatch } from '@/lib/commandRuns'

const MAX_LINES = 3000

/** The changed files of a patch, each folded out to its lines. */
export function PatchView({ patch }: { patch: string }) {
  const { t } = useTranslation()
  const files = useMemo(() => parsePatch(patch), [patch])
  if (!files.length) return <p className="command-note">{t('command.task.noChanges')}</p>
  return <div className="command-patch">{files.map((file, index) => <details key={index + file.path} open={files.length <= 3 && file.lines.length < 400}>
    <summary><span title={file.path}>{file.path}</span>{file.change !== 'changed' && <em>{t('command.patch.' + file.change)}</em>}<b className="is-add">+{file.additions}</b><b className="is-remove">−{file.deletions}</b></summary>
    {file.binary ? <p className="command-note">{t('command.patch.binary')}</p> : <pre tabIndex={0}>{file.lines.slice(0, MAX_LINES).map((line, row) => <span key={row} className={'is-' + line.kind}>{(line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : line.kind === 'context' ? ' ' : '') + line.text + '\n'}</span>)}</pre>}
    {file.lines.length > MAX_LINES && <p className="command-note">{t('command.patch.more', { count: file.lines.length - MAX_LINES })}</p>}
  </details>)}</div>
}
