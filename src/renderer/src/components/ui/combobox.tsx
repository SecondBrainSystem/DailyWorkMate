import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronsUpDown, Search } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

export interface ComboboxOption {
  value: string
  label: string
  description?: string
  group?: string
}

interface ComboboxProps {
  options: ComboboxOption[]
  value?: string
  onChange: (value: string) => void
  placeholder: string
  /** Shown instead of the placeholder when `value` is set but is not one of the options. */
  fallbackLabel?: string
  emptyText: string
  disabled?: boolean
  className?: string
  id?: string
}

export function Combobox({
  options,
  value,
  onChange,
  placeholder,
  fallbackLabel,
  emptyText,
  disabled = false,
  className,
  id,
}: ComboboxProps) {
  const { t } = useTranslation()
  const [isOpen, setIsOpen] = React.useState(false)
  const [searchQuery, setSearchQuery] = React.useState('')
  const [activeIndex, setActiveIndex] = React.useState(0)
  const containerRef = React.useRef<HTMLDivElement>(null)
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const popupRef = React.useRef<HTMLDivElement>(null)
  const listId = React.useId()
  const optionId = (index: number) => `${listId}-${index}`

  const filteredOptions = React.useMemo(() => {
    if (!searchQuery) return options
    return options.filter(option =>
      option.label.toLowerCase().includes(searchQuery.toLowerCase()) ||
      option.value.toLowerCase().includes(searchQuery.toLowerCase()) ||
      option.description?.toLowerCase().includes(searchQuery.toLowerCase())
    )
  }, [options, searchQuery])

  const selectedOption = options.find(option => option.value === value)

  // Groups keep their options together, so the keyboard order follows the groups and not `options`.
  const groupedOptions = React.useMemo(() => {
    const groups = new Map<string, ComboboxOption[]>()
    filteredOptions.forEach(option => {
      const group = option.group || t('common.other')
      groups.set(group, [...(groups.get(group) || []), option])
    })
    let start = 0
    return [...groups].map(([group, items]) => {
      const entry = { group, items, start }
      start += items.length
      return entry
    })
  }, [filteredOptions, t])
  const orderedOptions = React.useMemo(() => groupedOptions.flatMap(group => group.items), [groupedOptions])

  const open = () => {
    setActiveIndex(Math.max(0, orderedOptions.findIndex(option => option.value === value)))
    setIsOpen(true)
  }

  const close = React.useCallback((restoreFocus: boolean) => {
    setIsOpen(false)
    setSearchQuery('')
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  React.useEffect(() => {
    if (!isOpen) return
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) close(false)
    }
    // A Radix dialog closes on Escape from a capture listener on the document. The popup claims the
    // key one step earlier, so only the popup closes.
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (!event.isComposing) close(true)
    }

    document.addEventListener('mousedown', handleClickOutside)
    window.addEventListener('keydown', handleEscape, true)
    popupRef.current?.scrollIntoView({ block: 'nearest' })
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      window.removeEventListener('keydown', handleEscape, true)
    }
  }, [isOpen, close])

  React.useEffect(() => {
    if (isOpen) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: 'nearest' })
  }, [isOpen, listId, activeIndex])

  const handleSelect = (optionValue: string) => {
    onChange(optionValue)
    close(true)
  }

  const handleSearchKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return
    const last = orderedOptions.length - 1
    const targets: Record<string, number | undefined> = {
      ArrowDown: Math.min(activeIndex + 1, last),
      ArrowUp: activeIndex - 1,
      Home: 0,
      End: last,
    }
    const next = targets[event.key]
    if (next !== undefined) {
      event.preventDefault()
      setActiveIndex(Math.max(next, 0))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (orderedOptions[activeIndex]) handleSelect(orderedOptions[activeIndex].value)
    }
  }

  return (
    <div
      ref={containerRef}
      className={cn('relative', className)}
      onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close(false) }}
    >
      <Button
        ref={triggerRef}
        id={id}
        type="button"
        variant="outline"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listId : undefined}
        disabled={disabled}
        onClick={() => { if (isOpen) close(false); else open() }}
        onKeyDown={event => { if (!isOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) { event.preventDefault(); open() } }}
        className="w-full justify-between"
      >
        <span className="truncate">
          {selectedOption ? selectedOption.label : fallbackLabel || placeholder}
        </span>
        <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
      </Button>

      {isOpen && (
        <div ref={popupRef} className="absolute z-50 w-full mt-1 bg-popover border rounded-xl shadow-overlay overflow-hidden">
          <div className="p-2 border-b">
            <div className="flex items-center gap-2">
              <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
              <input
                role="combobox"
                aria-label={t('common.search')}
                aria-autocomplete="list"
                aria-expanded
                aria-controls={listId}
                aria-activedescendant={orderedOptions.length > 0 ? optionId(activeIndex) : undefined}
                placeholder={t('common.search')}
                value={searchQuery}
                onChange={(e) => { setSearchQuery(e.target.value); setActiveIndex(0) }}
                onKeyDown={handleSearchKeyDown}
                className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                autoFocus
              />
            </div>
          </div>

          {filteredOptions.length === 0 && (
            <div role="status" className="py-6 text-center text-sm text-muted-foreground">
              {emptyText}
            </div>
          )}
          {/* Pressing the mouse here must not take the focus, or the arrow keys stop working. */}
          <div id={listId} role="listbox" aria-label={placeholder} className="max-h-60 overflow-auto" onMouseDown={event => event.preventDefault()}>
            {groupedOptions.map(({ group, items, start }) => (
              <div key={group} role="group" aria-label={group}>
                <div className="px-2 py-1.5 text-xs font-semibold text-muted-foreground bg-muted/50" aria-hidden="true">
                  {group}
                </div>
                {items.map((option, offset) => (
                  <div
                    key={option.value}
                    id={optionId(start + offset)}
                    role="option"
                    aria-selected={value === option.value}
                    onMouseMove={() => setActiveIndex(start + offset)}
                    onClick={() => handleSelect(option.value)}
                    className={cn(
                      'flex items-center gap-2 px-2 py-1.5 text-sm cursor-pointer',
                      activeIndex === start + offset && 'bg-accent'
                    )}
                  >
                    <Check
                      className={cn(
                        'h-4 w-4 shrink-0',
                        value === option.value ? 'opacity-100' : 'opacity-0'
                      )}
                    />
                    <div className="flex min-w-0 flex-1 flex-col break-words">
                      <span>{option.label}</span>
                      {option.description && (
                        <span className="text-xs text-muted-foreground">
                          {option.description}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
