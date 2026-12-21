import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CompanionAPI, CompanionMessage, CompanionSnapshot, TodoCopyMode, WorkspaceGrant } from '@shared/companion'
import { DAILY_NOTE_LIMIT, dailyChatDraft, dailySourceId, discoverDailyTodos, parseDailyMemo, rankDailySources, type DailyMemo, type DailyTodoDiscovery } from '@/lib/dailyTodo'
import { editMarkdownTask, setMarkdownTask, type TodoTaskEdit, type TodoTaskStatus } from '@shared/todoMarkdown'

const emptyDiscovery: DailyTodoDiscovery = { sources: [], matched: false, errors: [], limited: false }
// Global (every workspace): the user closed the note; and what was settled about a folder for the notes, so that one
// is neither made nor offered a second time: 'later' (a blank note for now) or 'created' (a folder was made; when
// its authorization is removed afterwards, it is not made again unasked).
const HIDDEN_KEY = 'dailyworkmate.dailyTodo.hidden'
const FOLDER_SETUP_KEY = 'dailyworkmate.dailyTodo.folderSetup'
type FolderChoice = '' | 'later' | 'created'
const readFlag = (key: string, value: string) => { try { return localStorage.getItem(key) === value } catch { return false } }
const readFolderChoice = (): FolderChoice => {
  try { const value = localStorage.getItem(FOLDER_SETUP_KEY); return value === 'later' || value === 'created' ? value : '' } catch { return '' }
}
const writeFlag = (key: string, value: string | null) => {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value) }
  catch (error) { console.warn('[DailyTodo] Save preference:', error) }
}

export function useDailyTodo({ api, workspaces, messages, workspaceId, active, busy, onSnapshot }: {
  api: CompanionAPI | undefined; workspaces: WorkspaceGrant[]; messages: CompanionMessage[]
  workspaceId: string; active: boolean; busy: boolean
  /** The folder grants changed (a Daily Todo folder was created and authorized). */
  onSnapshot: (snapshot: CompanionSnapshot) => void
}) {
  const key = 'dailyworkmate.dailyTodo.v1:' + (workspaceId || 'personal')
  const [stored, setStored] = useState<{ key: string; value: DailyMemo } | null>(null)
  const [storageError, setStorageError] = useState('')
  const memo = stored?.key === key ? stored.value : undefined
  const [discovery, setDiscovery] = useState({ identity: '', value: emptyDiscovery })
  const [reading, setReading] = useState({ id: '', content: '', revision: '', error: '', loading: false })
  const [operation, setOperation] = useState<'' | 'save' | 'copy' | 'copyUnfinished'>('')
  const [writeError, setWriteError] = useState('')
  const [copiedPath, setCopiedPath] = useState('')
  const mutation = useRef(0)
  const operating = useRef(false)
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(false)
  const [hidden, setHidden] = useState(() => readFlag(HIDDEN_KEY, 'true'))
  const [folderChoice, setFolderChoice] = useState<FolderChoice>(readFolderChoice)
  // The folder choices are shown when the user asks for them, or when the default folder could not be made.
  const [asking, setAsking] = useState(false)
  // The authorized folders for which the default folder was already tried, so a failure is not repeated.
  const [autoTried, setAutoTried] = useState('')
  const [folderSetup, setFolderSetup] = useState<{ busy: '' | 'pick' | 'app'; error: string; created: string }>({ busy: '', error: '', created: '' })
  // Snapshot refreshes create new arrays. Only real authorization changes restart discovery.
  const grantsIdentity = JSON.stringify(workspaces.map(({ id, name, path, writable }) => ({ id, name, path, writable })))
  const grants = useMemo<WorkspaceGrant[]>(() => JSON.parse(grantsIdentity), [grantsIdentity])
  const scanned = discovery.identity === grantsIdentity
  const found = scanned ? discovery.value : emptyDiscovery
  const sources = useMemo(() => rankDailySources(found.sources, workspaceId), [found.sources, workspaceId])
  const source = memo?.sourceId === 'personal' ? undefined : sources.find(item => item.id === memo?.sourceId) || sources[0]
  const writable = !source || grants.some(grant => grant.id === source.workspaceId && grant.writable)
  const context = key + grantsIdentity + (source?.id || '')
  const currentContext = useRef(context)
  currentContext.current = context
  const draft = useMemo(() => busy ? '' : dailyChatDraft(messages), [messages, busy])

  useEffect(() => {
    try { setStored({ key, value: parseDailyMemo(localStorage.getItem(key)) }); setStorageError('') }
    catch (error) { setStored({ key, value: { enabled: false, text: '' } }); setStorageError(String(error)); console.warn('[DailyTodo] Read note:', error) }
  }, [key])

  const save = useCallback((value: DailyMemo) => {
    setStored({ key, value })
    try { localStorage.setItem(key, JSON.stringify(value)); setStorageError('') }
    catch (error) { setStorageError(String(error)); console.warn('[DailyTodo] Save note:', error) }
  }, [key])

  useEffect(() => {
    // Keep the completed plan across new conversations and restarts. Manual edits always win.
    if (!memo || memo.edited || !draft || draft === memo.text) return
    save({ ...memo, enabled: true, text: draft })
  }, [draft, memo, save])

  // Folders are looked through and the note is read again only while the note can be seen: not once it was
  // closed, and not while the window is hidden. A repeat that finds nothing new changes no state, so the page is
  // not rendered again every few seconds for it.
  const offScreen = () => typeof document !== 'undefined' && document.hidden
  useEffect(() => {
    if (!api || !active || hidden) return
    let cancelled = false, timer: ReturnType<typeof setTimeout>
    const scan = async (first: boolean) => {
      if (!first && offScreen()) { timer = setTimeout(() => void scan(false), 15000); return }
      if (first) setLoading(true)
      const value = await discoverDailyTodos(api, grants, () => cancelled)
      if (cancelled) return
      setDiscovery(current => current.identity === grantsIdentity && JSON.stringify(current.value) === JSON.stringify(value) ? current : { identity: grantsIdentity, value })
      if (first) setLoading(false)
      timer = setTimeout(() => void scan(false), 15000)
    }
    void scan(true)
    return () => { cancelled = true; clearTimeout(timer); setLoading(false) }
  }, [api, active, hidden, grants, grantsIdentity, revision])

  useEffect(() => {
    if (!api || !active || hidden || !source || operation) return
    const { id, workspaceId, relativePath } = source
    let cancelled = false, timer: ReturnType<typeof setTimeout>
    const read = async (first: boolean) => {
      if (!first && offScreen()) { timer = setTimeout(() => void read(false), 5000); return }
      const generation = mutation.current
      // Only the first read shows the note as loading; the quiet repeats every five seconds do not.
      if (first) setReading(current => current.id === id ? { ...current, loading: true } : { id, content: '', revision: '', error: '', loading: true })
      try {
        const file = await api.readTodo(workspaceId, relativePath)
        if (!cancelled && generation === mutation.current) setReading(current => current.id === id && !current.loading && !current.error
          && current.revision === file.revision && current.content === file.content ? current : { id, ...file, error: '', loading: false })
      } catch (error) {
        if (!cancelled && generation === mutation.current) setReading(current => current.id === id && !current.loading && current.error === String(error) ? current : { ...current, id, error: String(error), loading: false })
      }
      if (!cancelled) timer = setTimeout(() => void read(false), 5000)
    }
    void read(true)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [api, active, hidden, source?.id, grantsIdentity, revision, operation])

  const personal = memo?.text || ''
  const content = source ? (reading.id === source.id ? reading.content : '') : memo?.edited ? personal : personal || draft
  const changeTask = async (line: number, status: TodoTaskStatus) => {
    if (operating.current || !writable) return
    setWriteError(''); setCopiedPath('')
    if (!source) {
      try { save({ enabled: true, text: setMarkdownTask(content, line, status), sourceId: 'personal', edited: true }) }
      catch (error) { setWriteError(String(error)) }
      return
    }
    if (!api || reading.id !== source.id || !reading.revision) return
    operating.current = true; mutation.current++; setOperation('save')
    try {
      const document = await api.setTodoTask(source.workspaceId, source.relativePath, { revision: reading.revision, line, status })
      if (currentContext.current === context) setReading({ id: source.id, ...document, error: '', loading: false })
    } catch (error) {
      console.warn('[DailyTodo] Save task:', error)
      if (currentContext.current === context) setWriteError(String(error))
    } finally { operating.current = false; setOperation(''); setRevision(value => value + 1) }
  }
  const editTask = async (edit: TodoTaskEdit, expectedContent: string): Promise<boolean> => {
    if (operating.current || !writable) return false
    setWriteError(''); setCopiedPath('')
    if (content !== expectedContent) {
      setWriteError('便签已更新，请取消并重新打开编辑，保留需要的修改。 / The note changed; cancel and reopen the editor before retrying.')
      return false
    }
    if (!source) {
      try {
        const text = editMarkdownTask(content, edit)
        if (text.length > DAILY_NOTE_LIMIT) throw new Error('便签已达到 20000 字符上限。 / This note exceeds the 20000 character limit.')
        save({ enabled: true, text, sourceId: 'personal', edited: true })
        return true
      } catch (error) { setWriteError(String(error)); return false }
    }
    if (!api || reading.id !== source.id || !reading.revision || reading.error) return false
    operating.current = true; mutation.current++; setOperation('save')
    try {
      const document = await api.editTodoTask(source.workspaceId, source.relativePath, { revision: reading.revision, edit })
      if (currentContext.current !== context) return false
      setReading({ id: source.id, ...document, error: '', loading: false })
      return true
    } catch (error) {
      console.warn('[DailyTodo] Edit task:', error)
      if (currentContext.current === context) setWriteError(String(error))
      return false
    } finally { operating.current = false; setOperation(''); setRevision(value => value + 1) }
  }
  const copyToday = async (mode: TodoCopyMode = 'all') => {
    if (!source || !api || !writable || operating.current) return
    operating.current = true; mutation.current++; setOperation(mode === 'unfinished' ? 'copyUnfinished' : 'copy'); setWriteError(''); setCopiedPath('')
    try {
      const result = await api.copyTodoToday(source.workspaceId, source.relativePath, mode)
      if (currentContext.current !== context) return
      const created = { ...source, relativePath: result.relativePath, id: dailySourceId(source.workspaceId, result.relativePath) }
      setDiscovery(current => ({ identity: grantsIdentity, value: { ...current.value, matched: true,
        sources: [...current.value.sources.filter(item => item.id !== created.id), created] } }))
      setReading({ id: created.id, ...result.document, error: '', loading: false })
      save({ enabled: true, text: personal, edited: memo?.edited, sourceId: created.id })
      setCopiedPath(result.relativePath)
    } catch (error) {
      console.warn('[DailyTodo] Copy today:', error)
      if (currentContext.current === context) setWriteError(String(error))
    } finally { operating.current = false; setOperation(''); setRevision(value => value + 1) }
  }
  const createFolder = async (location: 'pick' | 'app', unasked = false) => {
    if (!api || folderSetup.busy) return
    setFolderSetup({ busy: location, error: '', created: '' })
    try {
      const result = await api.createDailyTodoFolder(location)
      if (!result) { setFolderSetup({ busy: '', error: '', created: '' }); return }
      // Show the new folder's note rather than a previously chosen personal note.
      save({ enabled: true, text: memo?.text || '', ...(memo?.edited ? { edited: true } : {}) })
      writeFlag(FOLDER_SETUP_KEY, 'created'); setFolderChoice('created'); setAsking(false)
      onSnapshot(result.snapshot)
      setFolderSetup({ busy: '', error: '', created: result.path })
    } catch (error) {
      console.warn('[DailyTodo] Create folder:', error)
      // The choices show the reason and the ways on: another place, once more, or a blank note for now.
      if (unasked) setAsking(true)
      setFolderSetup({ busy: '', error: error instanceof Error ? error.message : String(error), created: '' })
    }
  }
  // The note is there without a folder too, and gets its default home without a question: DailyNote next to the
  // assistant's data, made and authorized when it is missing. Once per set of authorized folders; not when one of
  // them could not be looked through (the notes may be in it), and not after the user settled it another way.
  const autoDue = scanned && !found.matched && !found.errors.length && !found.limited && !folderChoice && !asking && autoTried !== grantsIdentity
  useEffect(() => {
    if (!autoDue || !api || !active || hidden || folderSetup.busy) return
    setAutoTried(grantsIdentity)
    void createFolder('app', true)
  }, [autoDue, api, active, hidden, folderSetup.busy, grantsIdentity]) // eslint-disable-line react-hooks/exhaustive-deps
  const creating = !asking && (autoDue || folderSetup.busy === 'app')
  return {
    /** Shown until the user closes it, with or without notes: an empty note keeps its place beside the chat. */
    visible: !hidden,
    /**
     * 'creating': the default folder is being made. 'ask': the folder choices are open. 'later': a blank note without
     * a folder, which can still get one.
     */
    folderSetup: !scanned ? 'checking' as const : found.matched ? 'done' as const : asking ? 'ask' as const : creating ? 'creating' as const : 'later' as const,
    folderBusy: folderSetup.busy, folderError: folderSetup.error, folderCreated: folderSetup.created,
    createFolder: (location: 'pick' | 'app') => { void createFolder(location) },
    postponeFolder: () => { writeFlag(FOLDER_SETUP_KEY, 'later'); setFolderChoice('later'); setAsking(false); setFolderSetup({ busy: '', error: '', created: '' }) },
    askFolder: () => setAsking(true),
    show: () => { writeFlag(HIDDEN_KEY, null); setHidden(false); save({ ...(memo || { text: '' }), enabled: true }) },
    hide: () => { writeFlag(HIDDEN_KEY, 'true'); setHidden(true) },
    sources, source, content, personal, draft, writable, operation, writeError, copiedPath, changeTask, editTask, copyToday,
    identity: context,
    ready: !creating && (!source || reading.id === source.id && !!reading.revision && !reading.error),
    clearWriteError: () => setWriteError(''),
    loading: loading || creating || (!!source && (reading.id !== source.id || reading.loading)),
    error: source && reading.id === source.id ? reading.error : '',
    discoveryErrors: found.errors, limited: found.limited, storageError,
    refresh: () => setRevision(value => value + 1),
    select: (sourceId: string) => { setWriteError(''); setCopiedPath(''); save({ enabled: true, text: personal, edited: memo?.edited, sourceId }) },
    edit: (text: string) => save({ enabled: true, text, sourceId: 'personal', edited: true }),
    fromChat: !source && !memo?.edited && !!(personal || draft),
  }
}

export type DailyTodoModel = ReturnType<typeof useDailyTodo>
