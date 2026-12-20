import type { ReactNode } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useGuardedNavigate } from '@/components/layout/navigationGuard'

/** A "go to the setting" button inside a hint or error; it respects the unsaved-changes guard. */
export function JumpLink({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  const navigate = useGuardedNavigate()
  return <button type="button" className={cn('inline-flex items-center gap-0.5 font-medium underline underline-offset-2 hover:opacity-80', className)} onClick={() => navigate(to)}>
    {children}<ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
  </button>
}
