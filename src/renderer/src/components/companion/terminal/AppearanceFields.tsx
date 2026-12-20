import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Minus, Plus } from 'lucide-react'
import { DEFAULT_APPEARANCE, FONT_SIZE, onAppearance, readAppearance, saveAppearance, schemeTheme, TERMINAL_SCHEMES, type TerminalAppearance } from '@/lib/terminalAppearance'

/** The current look, kept in step with every change made anywhere. */
export function useTerminalAppearance(): TerminalAppearance {
  const [appearance, setAppearance] = useState(readAppearance)
  useEffect(() => onAppearance(setAppearance), [])
  return appearance
}

/** Colours, font and behaviour of all terminals; every change applies at once. */
export function AppearanceFields() {
  const { t } = useTranslation()
  const appearance = useTerminalAppearance()
  const [font, setFont] = useState(appearance.fontFamily)
  useEffect(() => setFont(appearance.fontFamily), [appearance.fontFamily])
  const theme = schemeTheme(appearance.scheme)
  const size = (step: number) => saveAppearance({ fontSize: appearance.fontSize + step })
  const toggle = (name: 'cursorBlink' | 'confirmPaste' | 'copyOnSelect' | 'highlight' | 'gpu') => <label><input type="checkbox" role="switch" aria-label={t('terminal.look.' + name)} checked={appearance[name]} onChange={event => saveAppearance({ [name]: event.target.checked })} /><span>{t('terminal.look.' + name)}<small>{t('terminal.look.' + name + 'Hint')}</small></span></label>
  const changed = (Object.keys(DEFAULT_APPEARANCE) as Array<keyof TerminalAppearance>).some(key => appearance[key] !== DEFAULT_APPEARANCE[key])
  return <section className="terminal-look" aria-label={t('terminal.look.title')}>
    <h3>{t('terminal.look.title')}{changed && <button type="button" onClick={() => saveAppearance(DEFAULT_APPEARANCE)}>{t('terminal.look.reset')}</button>}</h3>
    <label className="terminal-look-field">{t('terminal.look.scheme')}<select aria-label={t('terminal.look.scheme')} value={appearance.scheme} onChange={event => saveAppearance({ scheme: event.target.value })}>{TERMINAL_SCHEMES.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
    <div className="terminal-look-preview" aria-hidden="true" style={{ background: theme.background, color: theme.foreground }}><span style={{ color: theme.green || '#4e9a06' }}>~/app</span> $ npm test <b style={{ color: theme.brightGreen || '#8ae234' }}>ok</b> <b style={{ color: theme.brightRed || '#ef2929' }}>fail</b> <b style={{ color: theme.brightYellow || '#fce94f' }}>warn</b> <b style={{ color: theme.brightBlue || '#729fcf' }}>info</b></div>
    <div className="terminal-look-field">{t('terminal.look.fontSize')}<span className="terminal-look-size"><button type="button" aria-label={t('terminal.look.smaller')} disabled={appearance.fontSize <= FONT_SIZE.min} onClick={() => size(-1)}><Minus size={14} /></button><output>{appearance.fontSize}</output><button type="button" aria-label={t('terminal.look.larger')} disabled={appearance.fontSize >= FONT_SIZE.max} onClick={() => size(1)}><Plus size={14} /></button><small>{t('terminal.look.fontSizeHint')}</small></span></div>
    <label className="terminal-look-field">{t('terminal.look.font')}<input type="text" aria-label={t('terminal.look.font')} placeholder="Cascadia Code, JetBrains Mono" spellCheck={false} value={font} onChange={event => setFont(event.target.value)} onBlur={() => saveAppearance({ fontFamily: font })} onKeyDown={event => { if (event.key === 'Enter') saveAppearance({ fontFamily: font }) }} /></label>
    <label className="terminal-look-field">{t('terminal.look.cursor')}<select aria-label={t('terminal.look.cursor')} value={appearance.cursorStyle} onChange={event => saveAppearance({ cursorStyle: event.target.value as TerminalAppearance['cursorStyle'] })}>{(['bar', 'block', 'underline'] as const).map(value => <option key={value} value={value}>{t('terminal.look.cursors.' + value)}</option>)}</select></label>
    {toggle('cursorBlink')}{toggle('confirmPaste')}{toggle('copyOnSelect')}{toggle('highlight')}{toggle('gpu')}
  </section>
}
