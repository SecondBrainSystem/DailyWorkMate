import type { ComponentType, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import { usePageVisible, useToolbarSlot } from './toolbarSlot'

interface PageHeaderProps {
  title: ReactNode
  /** Context shown only as the title's tooltip, so headers stay a single uncluttered line. */
  description?: ReactNode
  icon?: ComponentType<{ className?: string }>
  actions?: ReactNode
  className?: string
}

/**
 * The page's title and actions, shown in the window's toolbar (where the title bar was), so the page itself starts
 * with its content. Outside the main layout (no toolbar) it stays a row at the top of the page.
 */
export function PageHeader({ title, description, icon: Icon, actions, className }: PageHeaderProps) {
  const slot = useToolbarSlot()
  const visible = usePageVisible()
  const header = (
    <header className={cn('page-header', className)}>
      <div className="page-header-main">
        {Icon && (
          <div className="page-header-icon" aria-hidden="true">
            <Icon />
          </div>
        )}
        <div className="page-header-text">
          <h1 className="page-header-title" title={typeof description === 'string' ? description : undefined}>{title}</h1>
        </div>
      </div>
      {actions && <div className="page-header-actions">{actions}</div>}
    </header>
  )
  if (slot === undefined) return header
  return slot && visible ? createPortal(header, slot) : null
}
