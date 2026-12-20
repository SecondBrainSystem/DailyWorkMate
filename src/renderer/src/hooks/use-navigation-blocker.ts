import { useEffect } from 'react'
import { useNavigationStore, type NavigationBlockerText } from '@/stores/navigationStore'

/**
 * Asks before leaving the page or tab while `active`; the layout's navigation guard shows the dialog.
 * `id` must be unique among the forms that can be mounted together.
 */
export function useNavigationBlocker(id: string, active: boolean, { message, title, confirmLabel }: NavigationBlockerText) {
  const registerBlocker = useNavigationStore(state => state.registerBlocker)
  const unregisterBlocker = useNavigationStore(state => state.unregisterBlocker)
  useEffect(() => {
    if (!active) return
    registerBlocker(id, message, { title, confirmLabel })
    return () => unregisterBlocker(id)
  }, [id, active, message, title, confirmLabel, registerBlocker, unregisterBlocker])
}
