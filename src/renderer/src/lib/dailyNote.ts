/** Where the Daily Todo note is. It has one place at a time, so there is one note and one set of data. */
export interface NoteState {
  /** The user closed the note beside the Assistant's chat (kept across restarts). */
  hidden: boolean
  /** Opened from the top bar over another page; it stays, from page to page, until it is closed. */
  floating: boolean
  /** The Assistant's chat, where the note has its own place, is on screen. */
  chat: boolean
}

/** In its place beside the Assistant's chat. */
export const noteDocked = (state: NoteState) => state.chat && !state.hidden
/** Over the page: anywhere but beside the chat that shows it already. */
export const noteFloats = (state: NoteState) => state.floating && !noteDocked(state)
export const noteShown = (state: NoteState) => noteDocked(state) || state.floating

/** Closes the note on screen. Closing it over another page leaves its place beside the chat as the user set it. */
export const closeNote = <T extends NoteState>(state: T): T => ({ ...state, floating: false, hidden: state.hidden || state.chat })
/** The top bar's button: closes the note on screen, or opens it, in its own place where there is one. */
export const toggleNote = <T extends NoteState>(state: T): T => noteShown(state) ? closeNote(state)
  : state.chat ? { ...state, hidden: false } : { ...state, floating: true }
