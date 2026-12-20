import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Snowflake, TimerReset } from 'lucide-react'
import type { AccountRest } from '@shared/types'
import { Button } from '@/components/ui/button'
import { useToast } from '@/hooks/use-toast'
import { useAccountHealthStore } from '@/stores/accountHealthStore'
import { useErrorText } from '@/lib/errors'
import { cn } from '@/lib/utils'

type Translate = (key: string, options?: Record<string, unknown>) => string

/** "45 秒", "9 分钟", "2 小时 5 分钟", "3 天" */
export function formatRemaining(ms: number, t: Translate): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000))
  if (seconds < 60) return t('providers.health.remaining.seconds', { count: seconds })
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return t('providers.health.remaining.minutes', { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return t('providers.health.remaining.hours', { hours, minutes: minutes % 60 })
  return t('providers.health.remaining.days', { count: Math.round(hours / 24) })
}

/** The failure kind in words; unknown kinds keep their id. */
export const restReason = (rest: AccountRest, t: Translate) => t(`providers.health.kinds.${rest.kind}`, { defaultValue: rest.kind })

/** Re-render every few seconds so a countdown stays current. */
export function useNow(intervalMs = 5000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}

/** "冷却中 · 认证失败 · 9 分钟"; the tooltip has the model, the end time and the upstream's message. */
export function CooldownBadge({ rest, className }: { rest: AccountRest; className?: string }) {
  const { t, i18n } = useTranslation()
  const now = useNow()
  if (rest.until <= now) return null
  const label = [t(rest.hard ? 'providers.health.cooling' : 'providers.health.backoff'), restReason(rest, t), formatRemaining(rest.until - now, t)].join(' · ')
  const title = [
    rest.model ? t('providers.health.modelOnly', { model: rest.model }) : '',
    t(rest.hard ? 'providers.health.hardHint' : 'providers.health.softHint', { time: new Date(rest.until).toLocaleString(i18n.language) }),
    rest.message || '',
  ].filter(Boolean).join('\n')
  return (
    <span data-account-cooldown={rest.hard ? 'hard' : 'soft'} title={title} className={cn(
      'inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium',
      rest.hard ? 'border-warning/40 bg-warning/10 text-warning' : 'border-border bg-muted text-muted-foreground',
      className,
    )}>
      <Snowflake className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{rest.model ? `${rest.model} · ${label}` : label}</span>
    </span>
  )
}

/** "解除冷却": lifts every cooldown of the account at once. */
export function ClearCooldownButton({ accountId, className, size = 'sm' }: { accountId: string; className?: string; size?: 'sm' | 'default' }) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const errorText = useErrorText()
  const clear = useAccountHealthStore(state => state.clear)
  const [busy, setBusy] = useState(false)
  return (
    <Button type="button" variant="outline" size={size} className={cn('gap-1.5', className)} disabled={busy} data-clear-cooldown={accountId}
      onClick={async event => {
        event.stopPropagation()
        setBusy(true)
        try {
          await clear(accountId)
          toast({ title: t('providers.health.cleared') })
        } catch (error) {
          toast({ title: t('providers.health.clearFailed'), description: errorText(error, t('providers.operationFailed')), variant: 'destructive' })
        } finally {
          setBusy(false)
        }
      }}>
      <TimerReset className="h-3.5 w-3.5" />{t('providers.health.clear')}
    </Button>
  )
}
