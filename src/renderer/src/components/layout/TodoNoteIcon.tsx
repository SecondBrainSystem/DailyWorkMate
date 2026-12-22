/** A sticky note with a turned-up corner, held by a piece of tape, with a done mark: the top bar's Daily Todo button. */
export function TodoNoteIcon() {
  return <svg className="todo-note-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path className="todo-note-paper" d="M20 14.5V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h7.5z" />
    <path d="M13.5 21v-4.5a2 2 0 0 1 2-2H20" />
    <path d="m8 11.25 2 2 4-4.25" />
    <path className="todo-note-tape" d="M9.5 4h5" />
  </svg>
}
