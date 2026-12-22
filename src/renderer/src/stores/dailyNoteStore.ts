import { create } from 'zustand'
import { closeNote, toggleNote, type NoteState } from '@/lib/dailyNote'

const HIDDEN_KEY = 'dailyworkmate.dailyTodo.hidden'
const readHidden = () => { try { return localStorage.getItem(HIDDEN_KEY) === 'true' } catch { return false } }
const saveHidden = (hidden: boolean) => {
  try { if (hidden) localStorage.setItem(HIDDEN_KEY, 'true'); else localStorage.removeItem(HIDDEN_KEY) }
  catch (error) { console.warn('[DailyTodo] Save preference:', error) }
}

interface DailyNoteStore extends NoteState {
  toggle: () => void
  close: () => void
  /** The Assistant reports whether its chat is on screen. */
  setChat: (chat: boolean) => void
}

/** Shared by the top bar's button, the layout and the Assistant, which owns the note itself (see lib/dailyNote.ts). */
export const useDailyNoteStore = create<DailyNoteStore>((set, get) => {
  const change = (next: NoteState) => { if (next.hidden !== get().hidden) saveHidden(next.hidden); set({ hidden: next.hidden, floating: next.floating }) }
  return { hidden: readHidden(), floating: false, chat: false, toggle: () => change(toggleNote(get())), close: () => change(closeNote(get())), setChat: chat => set({ chat }) }
})
