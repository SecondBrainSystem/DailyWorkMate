import { createContext, useContext } from 'react'

/**
 * The toolbar's middle, where the shown page puts its title and actions (a unified toolbar, as in macOS apps).
 * Undefined outside the main layout; null until the toolbar has mounted.
 */
export const ToolbarSlotContext = createContext<HTMLElement | null | undefined>(undefined)

/** The toolbar's place for the tabs of a sidebar entry with several pages (SectionLayout); same states as above. */
export const ToolbarNavSlotContext = createContext<HTMLElement | null | undefined>(undefined)

/**
 * False for a page kept mounted behind the shown one (the Assistant and AI Chat stay mounted so their replies go on):
 * its header must not reach the toolbar.
 */
export const PageVisibleContext = createContext(true)

export const useToolbarSlot = (): HTMLElement | null | undefined => useContext(ToolbarSlotContext)
export const useToolbarNavSlot = (): HTMLElement | null | undefined => useContext(ToolbarNavSlotContext)
export const usePageVisible = (): boolean => useContext(PageVisibleContext)
