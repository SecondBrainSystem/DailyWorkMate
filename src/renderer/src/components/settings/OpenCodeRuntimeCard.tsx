import { useTranslation } from 'react-i18next'
import { AlertCircle, CheckCircle2, Download, ExternalLink, Loader2, RefreshCw, SquareTerminal } from 'lucide-react'
import { useIsChinese } from '@/hooks/useIsChinese'
import { useOpenCodeRuntime } from '@/hooks/useOpenCodeRuntime'

const pill = 'px-4 py-2 rounded-full text-sm font-medium transition-all duration-200 flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-60'

/**
 * The OpenCode V2 runtime's version and update in Settings → About, next to the application's own update, so it is
 * found without opening the Assistant's OpenCode dialog. Both places show the same state (`useOpenCodeRuntime`).
 */
export function OpenCodeRuntimeCard() {
  const { t } = useTranslation()
  const chinese = useIsChinese()
  const runtime = useOpenCodeRuntime()
  if (!runtime.supported) return null
  const { status, busy, checking, installing, releaseUrl } = runtime
  const unknown = t('companion.opencode.unknown')
  const version = status?.currentVersion
    || (runtime.loading ? t('companion.opencode.loading') : status?.source === 'missing' ? t('companion.opencode.missing') : unknown)
  const checked = status?.checkedAt ? new Date(status.checkedAt).toLocaleString(chinese ? 'zh-CN' : 'en-US') : unknown

  return (
    <div className="glass-card p-6" data-opencode-runtime aria-busy={busy}>
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-6">
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-bold text-[var(--text-primary)] flex items-center gap-2">
            <SquareTerminal className="w-4 h-4 text-[var(--accent-primary)]" />
            {t('companion.opencode.runtime')}
          </h3>
          <p className="text-xs text-[var(--text-muted)]">{t('about.opencodeHint')}</p>
          <p className="text-xs text-[var(--text-muted)]">
            {t('companion.opencode.installed')}:{' '}
            <span className={'text-[var(--text-primary)] ml-1' + (status?.currentVersion ? ' font-mono' : '')} data-opencode-version>{version}</span>
            <span className="mx-2 text-[var(--text-dim)]" aria-hidden="true">·</span>
            {t('companion.opencode.latest')}:{' '}
            <span className={'text-[var(--text-primary)] ml-1' + (status?.latestVersion ? ' font-mono' : '')}>{status?.latestVersion || unknown}</span>
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-3">
          {runtime.canInstall && (
            <button
              type="button"
              onClick={runtime.install}
              disabled={busy}
              className={pill + ' bg-[var(--accent-primary)] hover:bg-[color-mix(in_srgb,var(--accent-primary)_90%,transparent)] text-white shadow-lg shadow-[0_8px_20px_-6px_rgba(var(--accent-primary-rgb),0.35)]'}
            >
              {installing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
              {installing ? t('companion.opencode.installing') : t('companion.opencode.install')}
            </button>
          )}
          <button
            type="button"
            onClick={runtime.check}
            disabled={busy}
            className={pill + ' bg-[var(--glass-bg)] hover:bg-[var(--glass-bg-hover)] border border-[var(--glass-border)] hover:border-[var(--glass-border-hover)] text-[var(--text-primary)]'}
          >
            {checking ? <Loader2 className="h-4 w-4 animate-spin text-[var(--text-muted)]" /> : <RefreshCw className="h-4 w-4 text-[var(--text-muted)]" />}
            {checking ? t('companion.opencode.checking') : t('companion.opencode.check')}
          </button>
        </div>
      </div>

      <div className="mt-4 pt-4 border-t border-[var(--glass-border)] flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        {runtime.error ? (
          <p role="alert" className="flex min-w-0 items-start gap-2 text-sm font-medium text-[var(--accent-error)]">
            <AlertCircle className="mt-0.5 w-4 h-4 shrink-0" />
            <span className="min-w-0 break-words">{runtime.error}</span>
          </p>
        ) : runtime.installed ? (
          <p role="status" className="flex items-center gap-2 text-sm font-medium text-[var(--accent-success)]">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {t('companion.opencode.updated')}
          </p>
        ) : runtime.current ? (
          <p role="status" className="flex items-center gap-2 text-sm font-medium text-[var(--accent-success)]">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {t('companion.opencode.current')}
          </p>
        ) : status?.updateAvailable && status.currentVersion ? (
          <p role="status" className="flex items-center gap-2 text-sm font-medium text-[var(--text-primary)]">
            <Download className="w-4 h-4 shrink-0 text-[var(--accent-primary)]" />
            {t('settings.updateAvailable')}
            {status.latestVersion ? ` v${status.latestVersion}` : ''}
          </p>
        ) : (
          <p className="text-xs text-[var(--text-muted)]">{t('about.opencodeDaily')}</p>
        )}
        <p className="flex items-center gap-3 text-xs text-[var(--text-muted)]">
          <span>{t('companion.opencode.checked')}: {checked}</span>
          {releaseUrl && (
            <button
              type="button"
              className="inline-flex items-center gap-1 text-[var(--accent-primary)] hover:underline"
              onClick={() => runtime.openRelease(releaseUrl)}
            >
              <ExternalLink className="w-3 h-3" />
              {t('companion.opencode.release')}
            </button>
          )}
        </p>
      </div>
    </div>
  )
}
