import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

interface CommitNumberInputProps extends Omit<React.ComponentProps<typeof Input>, 'value' | 'onChange' | 'type' | 'min' | 'max'> {
  value: number
  min: number
  max: number
  /** Called once with a valid integer when the field loses focus or Enter is pressed. */
  onCommit: (value: number) => void | Promise<unknown>
  /** For forms with their own Save button: also commit each valid number while it is typed. */
  commitOnChange?: boolean
}

/**
 * A whole-number setting that is validated and saved when editing finishes,
 * instead of writing the config on every keystroke. Escape restores the saved value.
 */
export function CommitNumberInput({ value, min, max, onCommit, commitOnChange = false, className, id, ...props }: CommitNumberInputProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = React.useState(String(value))
  const errorId = id ? `${id}-error` : undefined

  React.useEffect(() => { setDraft(String(value)) }, [value])

  const isValid = (text: string) => text.trim() !== '' && Number.isInteger(Number(text)) && Number(text) >= min && Number(text) <= max
  const valid = isValid(draft)

  const commit = (text = draft) => {
    if (isValid(text) && Number(text) !== value) void onCommit(Number(text))
  }

  return (
    <div className="space-y-1">
      <Input
        {...props}
        id={id}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={draft}
        aria-invalid={!valid}
        aria-describedby={!valid ? errorId : undefined}
        className={cn(!valid && 'border-destructive focus-visible:border-destructive focus-visible:ring-destructive/20', className)}
        onChange={(event) => {
          setDraft(event.target.value)
          if (commitOnChange) commit(event.target.value)
        }}
        onBlur={() => commit()}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit()
          if (event.key === 'Escape') setDraft(String(value))
        }}
      />
      {!valid && (
        <p id={errorId} className="text-xs text-destructive">
          {t('common.invalidNumber', { min, max })}
        </p>
      )}
    </div>
  )
}
