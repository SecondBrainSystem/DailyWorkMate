import { CircleHelp } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { OpenCodeFreeCatalogue } from '@shared/companion'
import { Button } from '@/components/ui/button'
import { HeaderPopover } from './HeaderPopover'

/**
 * Tips & help as a button in the control row; a dot marks a catalogue problem, a free-model limitation or a notice
 * (such as a failed Kilo refresh), so none of them needs a row of its own above the conversation.
 */
export function CompanionHints({ catalogue, loading = false, onRefresh, freeModelHint, folderDrop = false, notices = [] }: {
  catalogue?: OpenCodeFreeCatalogue
  loading?: boolean
  onRefresh: () => void
  freeModelHint?: string
  folderDrop?: boolean
  notices?: string[]
}) {
  const { t } = useTranslation()
  const catalogueNotice = catalogue && (loading || catalogue.error || catalogue.stale || !catalogue.models.length)
  if (!folderDrop && !catalogueNotice && !freeModelHint && !notices.length) return null
  const status = catalogueNotice
    ? loading ? t('companion.hints.loadingFree')
      : catalogue?.error ? t('companion.hints.freeUnavailable')
        : catalogue?.stale ? t('companion.hints.freeStale')
          : t('companion.hints.noFree')
    : freeModelHint ? t('companion.hints.freeModelGuidance') : notices[0] || ''
  const title = t('companion.hints.title') + (status ? ' · ' + status : '')
  return <HeaderPopover rootProps={{ 'data-companion-hints': status }} icon={<CircleHelp size={16} aria-hidden="true" />} label={t('companion.hints.title')} title={title}
    badge={!!catalogueNotice || !!freeModelHint || !!notices.length} panelClassName="companion-hints-body">
    {status && status !== notices[0] && <p className="companion-hints-status" role="status">{status}</p>}
    {notices.map(notice => <p key={notice} data-hints-notice className="companion-hints-status" role="status">{notice}</p>)}
    {catalogueNotice && <div data-free-models-status className="companion-hints-catalogue" aria-busy={loading}>
      <div className="min-w-0 flex-1 break-words">
        <p>{t('companion.hints.freeModels')}{loading ? t('companion.hints.loadingList') : catalogue?.error || (catalogue?.stale
          ? t('companion.hints.listExpired')
          : t('companion.hints.listEmpty'))}</p>
        {catalogue?.error && <p className="mt-1">{t('companion.hints.listError')}</p>}
      </div>
      <Button size="sm" variant="outline" disabled={loading} aria-label={t('companion.hints.refreshLabel')} onClick={onRefresh}>{t('companion.hints.refresh')}</Button>
    </div>}
    {freeModelHint && <p data-free-model-limit>{freeModelHint}</p>}
    {folderDrop && <p className="folder-drop-hint">{t('companion.hints.folderDrop')}</p>}
  </HeaderPopover>
}
