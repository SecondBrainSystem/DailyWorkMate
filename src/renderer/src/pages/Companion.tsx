import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { AlertCircle, ArrowDown, ArrowUpRight, Bot, Briefcase, ChevronLeft, CodeXml, Cpu, Eye, EyeOff, FileText, ListTodo, Paperclip, Folder, FolderCog, History, LoaderCircle, Maximize2, Mic, Minimize2, Pencil, Plus, RefreshCw, Send, Settings2, Sparkles, Square, Terminal, Upload, Volume2, VolumeX, X } from 'lucide-react'
import { ErrorText } from '@/components/ui/error-text'
import { JumpLink } from '@/components/ui/jump-link'
import { inOtherField, popoverOpen, shortcutLabel, useShortcuts } from '@/lib/shortcuts'
import { ModelSearch, recentOptions, recordRecentModel, useRecentModels, type ModelGroup } from '@/components/ui/model-search'
import { CompanionMessageItem } from '@/components/companion/CompanionMessageItem'
import { useErrorText } from '@/lib/errors'
import { createTextThrottle, streamTextInterval } from '@/lib/streamText'

import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirmation-provider'
import { PageHeader } from '@/components/layout/PageHeader'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Avatar } from '@/components/companion/Avatar'
import { DailyTodoNote } from '@/components/companion/DailyTodoNote'
import { noteDocked, noteFloats } from '@/lib/dailyNote'
import { useDailyNoteStore } from '@/stores/dailyNoteStore'
import { useDailyTodo } from '@/hooks/useDailyTodo'
import { CompanionSettings } from '@/components/companion/CompanionSettings'
import { OpenCodePanel } from '@/components/companion/OpenCodePanel'
import { CompanionHints } from '@/components/companion/CompanionHints'
import { AgentBoardPanel } from '@/components/companion/AgentBoardPanel'
import { boardActivity, isBoardShortcut, useAgentBoard } from '@/lib/agentBoard'
import type { AgentCard } from '@shared/agentBoard'
import { FolderDropDialog, useFolderDrop } from '@/components/companion/FolderDropDialog'
import { SshPromptDialog } from '@/components/companion/terminal/SshPromptDialog'
import { WorkSessions } from '@/components/companion/WorkSessions'
import { ModelCheckBadge } from '@/components/ui/model-check-badge'
import { clearPreverifyCache, isVerifiableModel, peekPreverify, preverifyModel, useModelPreverification } from '@/lib/modelPreverify'
import { WorkspaceGroupsPanel } from '@/components/companion/WorkspaceGroupsPanel'
import { AuthorizedFolders } from '@/components/companion/AuthorizedFolders'
import { RemoteFolderDialog } from '@/components/companion/RemoteFolderDialog'
import { useCommandRuns } from '@/hooks/useCommandRuns'
import { useCompanionCopy } from '@/components/companion/copy'
import { ActivityMark } from '@/components/companion/ActivityMark'
import { combineActivity, type ActivityState } from '@/lib/terminalActivity'
import { assistantActivity, unseenReply, type UnseenReply } from '@/lib/assistantActivity'
import { useAssistantActivity } from '@/stores/assistantActivityStore'
import { useVoice, type LiveVoiceEvent } from '@/components/companion/useVoice'
import { voiceSend } from '@/lib/voiceSend'
import { joinSpeech } from '@shared/recognition'
import { ChatHistoryDialog } from '@/components/chat/ChatHistoryDialog'
import { ChatWorkspaceAccess, WorkspaceAgentStatus } from '@/components/chat/ChatWorkspaceAccess'
import { useWorkspaceAgent } from '@/hooks/useWorkspaceAgent'
import { FOCUS_MODE_SHORTCUT, useFocusMode } from '@/hooks/useFocusMode'
import { chatWorkspaceIdentity, workspaceSelectionFromState, workspaceStateFields, type ChatWorkspaceSelection } from '@/lib/workspaceAgent'
import { ChatHistoryStorage, conversationSummary, createConversation, type ChatConversation, type ChatHistorySummary } from '@/lib/chatHistory'
import { attachedFileBlock, splitAttachedFiles } from '@/lib/attachedFiles'
import { companionScope as scopeFor } from '@/lib/companionGroups'
import { mergeCompanionSnapshot } from '@/lib/companionSnapshot'
import { createToolRecoveryCandidate, createToolRecoveryRetryInput, type ToolRecoveryCandidate } from '@/lib/companionToolRecovery'
import { describeWorkScope, useWorkSessions, type WorkScope } from '@/lib/workSessions'
import { DEFAULT_COMPANION_SETTINGS } from '../../../shared/companion'
import type { AgentEngine, AvatarState, CompanionMessage, CompanionMode, CompanionSettings as Settings, CompanionSnapshot, RemoteWorkspace, WorkspaceEntry, OpenCodeFreeCatalogue } from '@shared/companion'
import { fetchWithHeaderTimeout, readChatCompletionStream } from '@/lib/chatClient'
import { internalInferenceFetch } from '@/lib/internalInferenceClient'
import { useTerminalBrain, type WatchEvent } from '@/hooks/useTerminalBrain'
import { ChatTerminalAccess, TerminalApprovalCard, TerminalStatusStrip } from '@/components/companion/TerminalBrain'
import { runBrainTurn } from '@/lib/terminalBrain'
import { DEFAULT_TERMINAL_ACCESS, type TerminalAccessSettings } from '@shared/terminalBrain'
import { terminalBrainPrompt } from '@shared/terminalBrainPrompt'
import { isKiloFreeModel } from '@shared/freeModels'
import { useModelOwners } from '@/lib/modelCatalog'
import '@/components/companion/companion.css'

// xterm loads the first time the Terminal view opens.
const TerminalPanel = lazy(() => import('@/components/companion/TerminalPanel').then(module => ({ default: module.TerminalPanel })))
const companionHistory = new ChatHistoryStorage('dailyworkmate.companion.history.v1')
/** "Chat only" answers straight from the model; OpenCode v2 and Claude Code are workspace agents. */
type ChatEngine = AgentEngine | 'chat'
const HANDOFF_TOOL = 'use_workspace_agent'
const VIEW_KEY = 'dailyworkmate.companion.view'
// The commander's runs used to have their own tab; they are Work tabs now.
const readView = () => { try { const view = localStorage.getItem(VIEW_KEY) || 'chat'; return view === 'command' ? 'agent' : view } catch { return 'chat' } }
const STAGE_OPTIONS_KEY = 'dailyworkmate.companion.stageOptions'
// Work and Terminal can fold everything above the sessions into the tab row, leaving the space to the terminal.
const readStageOptions = () => { try { return localStorage.getItem(STAGE_OPTIONS_KEY) === 'true' } catch { return false } }
type View = 'chat' | 'agent' | 'terminal'
const saveView = (view: View) => { try { localStorage.setItem(VIEW_KEY, view) } catch { /* per-viewer convenience only */ } }
/** A UTF-8 text file sent inside the next message (the assistant's tools read text, not images). */
interface ComposerFile { name: string; content: string; size: number }
const MAX_ATTACHMENTS = 5
const ATTACHMENT_BYTES = 512 * 1024
const formatBytes = (size: number) => size < 1024 ? size + ' B' : size < 1024 * 1024 ? (size / 1024).toFixed(1) + ' KB' : (size / 1024 / 1024).toFixed(1) + ' MB'

/** The run of an agent a commander tab started, as its terminal names it (see agents/commanderHub). */
const COMMANDER_RUN = 'commander:'
export function Companion({ visible = true }: { visible?: boolean }) {
  const confirm = useConfirm(visible)
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const copy = useCompanionCopy()
  // Shown on the Work and Terminal tabs so a finished agent turn or command is visible from any view.
  const [terminalActivity, setTerminalActivity] = useState<ActivityState>('idle')
  const [workActivity, setWorkActivity] = useState<ActivityState>('idle')
  // A chat reply keeps running while Work, Terminal or another page is shown; how it ended waits here until the chat is shown again.
  const [chatUnseen, setChatUnseen] = useState<UnseenReply>(null)
  const activityDescription = (state: ActivityState) => state === 'idle' ? {} : { title: t('terminal.activity.' + state), 'aria-description': t('terminal.activity.' + state) }
  const [snapshot, setSnapshot] = useState<CompanionSnapshot | null>(null)
  const [settings, setSettings] = useState<Settings>(structuredClone(DEFAULT_COMPANION_SETTINGS))
  const [messages, setMessages] = useState<CompanionMessage[]>([])
  const [models, setModels] = useState<string[]>([])
  const [modelNames, setModelNames] = useState<Record<string, string>>({})
  // Configured models the proxy marks free (Cline free models, `:free` ids, models.dev price 0).
  const [configuredFree, setConfiguredFree] = useState<string[]>([])
  const [kiloModelsError, setKiloModelsError] = useState('')
  const [selectedModel, setSelectedModel] = useState('')
  const [toolRecovery, setToolRecovery] = useState<ToolRecoveryCandidate | null>(null)
  const [recoveryOpen, setRecoveryOpen] = useState(false)
  const [recoveryModel, setRecoveryModel] = useState('')
  const [freeCatalogue, setFreeCatalogue] = useState<OpenCodeFreeCatalogue>({ models: [], updatedAt: null, stale: true })
  const [freeModelsLoading, setFreeModelsLoading] = useState(true)
  const [openCodeOpen, setOpenCodeOpen] = useState(false)
  // The assistant always keeps its chat conversation; Work and Terminal are views beside it.
  const [mode, setMode] = useState<CompanionMode>(() => readView() === 'agent' ? 'agent' : 'chat')
  const [terminalOpen, setTerminalOpen] = useState(false)
  // Avatar and reading options stay folded under the avatar until opened.
  const [stageOptionsOpen, setStageOptionsOpen] = useState(readStageOptions)
  const saveStageOptions = (open: boolean) => { setStageOptionsOpen(open); try { localStorage.setItem(STAGE_OPTIONS_KEY, String(open)) } catch { /* per-viewer convenience only */ } }
  // The Terminal panel renders its options button into this slot of the control row (see TerminalPanel).
  const [terminalToolsSlot, setTerminalToolsSlot] = useState<HTMLDivElement | null>(null)
  // The Terminal panel (and its host process) loads the first time it is opened, then stays mounted.
  const [terminalMounted, setTerminalMounted] = useState(false)
  const [remoteFolderOpen, setRemoteFolderOpen] = useState(false)
  const [runFocus, setRunFocus] = useState<{ run: string; task: string; nonce: number }>()
  const [commanderFocus, setCommanderFocus] = useState<{ session: string; worker: string; nonce: number }>()
  useEffect(() => { if (terminalOpen) setTerminalMounted(true) }, [terminalOpen])
  const [groupsOpen, setGroupsOpen] = useState(false)
  // Folder grants live in one dialog; each Work session picks its folder when it opens.
  const [foldersOpen, setFoldersOpen] = useState(false)
  const [dropped, setDropped] = useState<{ paths: string[]; target: 'workspace' | 'terminal' } | null>(null)
  const [createdTerminalId, setCreatedTerminalId] = useState('')
  const [notice, setNotice] = useState('')
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [modelVerifying, setModelVerifying] = useState(false)
  const [error, setError] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [continuous, setContinuous] = useState(false)
  const [continuousPaused, setContinuousPaused] = useState(false)
  const [dismissedAvatarError, setDismissedAvatarError] = useState('')
  const [files, setFiles] = useState<WorkspaceEntry[]>([])
  const [folderPath, setFolderPath] = useState('')
  const [browserId, setBrowserId] = useState('')
  const [fileBusy, setFileBusy] = useState(false)
  // Text files sent with the next message. Size is measured once when attached, not on every render.
  const [attachments, setAttachments] = useState<ComposerFile[]>([])
  const filePicker = useRef<HTMLInputElement>(null)
  const [savingControl, setSavingControl] = useState(false)
  const [conversation, setConversation] = useState<ChatConversation | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyItems, setHistoryItems] = useState<ChatHistorySummary[]>([])
  const [historyBusy, setHistoryBusy] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const switching = useRef(false)
  const initVersion = useRef(0)
  // Latest chat state for async work and saving; the history record is built only when it is saved.
  const live = useRef({ conversation, selectedModel, messages, input, attachments })
  live.current = { conversation, selectedModel, messages, input, attachments }
  const followOutput = useRef(true)
  // Where the reader left the list: it is rebuilt each time the chat is shown (Work, Terminal and other pages unmount it).
  const savedScroll = useRef(0)
  const listObserver = useRef<ResizeObserver | null>(null)
  // The reader scrolled up from the newest message: a "Jump to latest" button appears.
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  const composer = useRef<HTMLTextAreaElement>(null)
  const controller = useRef<AbortController | null>(null)
  const busyRef = useRef(false)
  const recoveryRef = useRef<ToolRecoveryCandidate | null>(null)
  const mounted = useRef(true)
  const modelLoadVersion = useRef(0)
  const freeModelLoadVersion = useRef(0)
  const historyReady = useRef(false)
  const rateTimer = useRef<ReturnType<typeof setTimeout>>()
  const liveSettings = useRef(settings)
  liveSettings.current = settings
  const canSpeak = useRef(false)
  const messageList = useRef<HTMLDivElement | null>(null)
  const page = useRef<HTMLDivElement>(null)
  const sendRef = useRef<(text: string) => Promise<void>>(async () => {})
  // Set further down, once send() exists.
  const transcriptRef = useRef<(text: string) => void>(() => {})
  const liveVoiceRef = useRef<(event: LiveVoiceEvent) => void>(() => {})
  /** The live utterance: the composer text before it started, and its final segments so far. */
  const liveUtterance = useRef({ base: '', spoken: '' })
  const api = window.electronAPI?.companion
  const workspaceAgent = useWorkspaceAgent()
  const chatWorkspace = conversation ? workspaceSelectionFromState(conversation) : { workspaceId: '', groupId: '', accessScope: 'group' as const, relativePath: '' }
  const workspaceEnabled = Boolean(chatWorkspace.workspaceId)
  const chatEngine: ChatEngine = conversation?.agentEngine || 'opencode'
  const terminalAccess: TerminalAccessSettings = conversation?.terminalAccess || DEFAULT_TERMINAL_ACCESS
  // Watched terminals report results here; set further down, once send() exists.
  const watchRef = useRef<(event: WatchEvent) => void>(() => {})
  const followQueue = useRef<WatchEvent[]>([])
  const followTimes = useRef<number[]>([])
  const brain = useTerminalBrain(terminalAccess, conversation?.conversationId || '', event => watchRef.current(event))
  const engineLabel = (engine: ChatEngine) => engine === 'chat' ? t('companion.page.chatOnly') : engine === 'claude' ? 'Claude Code' : 'OpenCode v2'
  const showError = useCallback((message: string) => { if (mounted.current) { if (message === copy.noSpeech) { setNotice(copy.noSpeech); return }; setError(errorText(message)); setContinuousPaused(true) } }, [errorText, copy.noSpeech])
  const voice = useVoice(settings, copy, text => transcriptRef.current(text), showError, event => liveVoiceRef.current(event))
  const voiceRef = useRef(voice)
  voiceRef.current = voice
  const work = useWorkSessions(settings.model, () => companionHistory.conversations(), !!snapshot)
  const recentModelIds = useRecentModels()
  // Coding agents in Terminal and Work tabs; a click on a desktop notification opens the agent it names.
  const board = useAgentBoard(!!snapshot, card => openAgent(card), message => showError(message))
  const [revealTerminal, setRevealTerminal] = useState<{ id: string; nonce: number }>()
  const [revealWork, setRevealWork] = useState(0)
  const lastBoardCard = useRef('')
  const boardStates = useMemo(() => {
    const work: Record<string, ActivityState> = {}, terminal: Record<string, ActivityState> = {}
    // Commanders and their task terminals live in Work tabs too.
    let runWaiting = false
    for (const card of board.cards) {
      if (card.workSession) work[card.workSession] = boardActivity(card.status)
      // An agent a commander tab started: its waiting shows on that tab.
      else if (card.task?.run.startsWith(COMMANDER_RUN)) { if (card.status === 'waiting') work[card.task.run.slice(COMMANDER_RUN.length)] = 'waiting' }
      else if (card.run || card.task) runWaiting ||= card.status === 'waiting'
      else if (card.source === 'shell') terminal[card.id] = boardActivity(card.status)
    }
    return { work, terminal, workWaiting: runWaiting || Object.values(work).includes('waiting'), terminalWaiting: Object.values(terminal).includes('waiting') }
  }, [board.cards])
  const savedConversation = (): ChatConversation | null => {
    const { conversation, selectedModel, messages, input, attachments } = live.current
    return conversation ? createConversation({ ...conversation, model: selectedModel, messages, draft: input,
      draftAttachments: attachments.map((file, index) => ({ id: 'file-' + index, name: file.name, content: file.content, kind: 'text', mimeType: 'text/plain', size: file.size })),
    }) : null
  }

  const clearToolRecovery = () => {
    recoveryRef.current = null
    setToolRecovery(null); setRecoveryOpen(false); setRecoveryModel('')
  }

  useEffect(() => {
    if (!toolRecovery || !snapshot) return
    let unchanged = false
    try {
      unchanged = conversation?.conversationId === toolRecovery.conversationId
        && chatWorkspaceIdentity(snapshot, chatWorkspace, toolRecovery.sourceModel, settings.persona, toolRecovery.engine) === toolRecovery.workspaceAccess
    } catch { /* Revoked or changed access invalidates the one-shot retry. */ }
    if (!unchanged) {
      recoveryRef.current = null
      setToolRecovery(null); setRecoveryOpen(false); setRecoveryModel('')
      setNotice(t('companion.page.contextChanged'))
    }
  }, [toolRecovery, snapshot, conversation?.conversationId, chatWorkspace.workspaceId, chatWorkspace.groupId, chatWorkspace.accessScope, chatWorkspace.relativePath, settings.persona, t])

  const applyConversation = (entry: ChatConversation, defaultModel = settings.model) => {
    clearToolRecovery()
    workspaceAgent.reset()
    const next = { conversation: entry, selectedModel: entry.model || defaultModel, input: entry.draft || '',
      messages: entry.messages.map(message => ({ ...message, mode: 'chat' as const, createdAt: entry.createdAt })),
      attachments: (entry.draftAttachments || []).filter(file => file.kind === 'text').slice(0, MAX_ATTACHMENTS).map(({ name, content, size }) => ({ name, content, size })) }
    live.current = next
    followOutput.current = true; setAwayFromLatest(false)
    setConversation(next.conversation)
    setSelectedModel(next.selectedModel)
    setMessages(next.messages)
    setInput(next.input)
    setAttachments(next.attachments)
    setError('')
  }
  /** Load a saved chat (or a new one with `fresh`), saving the current one first. */
  const switchConversation = async (targetId?: string, fresh = false, removeId?: string) => {
    if (!historyReady.current || busyRef.current || switching.current) return
    switching.current = true; setHistoryBusy(true)
    setNotice('')
    setContinuous(false); voice.stop()
    try {
      // A new chat keeps the current workspace, engine and terminal access, so they need not be chosen again.
      const current = live.current.conversation
      const carried = current ? { ...workspaceStateFields(workspaceSelectionFromState(current)), ...(current.agentEngine ? { agentEngine: current.agentEngine } : {}), ...(current.terminalAccess ? { terminalAccess: current.terminalAccess } : {}) } : {}
      const next = (targetId ? await companionHistory.get(targetId) : fresh ? undefined : await companionHistory.activeForScope('chat')) || createConversation({
        messages: [], model: selectedModel, promptId: 'chat', vision: 'auto', thinking: 'auto', ...carried,
      })
      if (next.promptId !== 'chat') throw new Error(t('companion.page.oldWorkRecord'))
      await companionHistory.transition(next, removeId ? undefined : savedConversation() || undefined, removeId)
      if (!mounted.current) return
      applyConversation(next)
      setHistoryItems(await companionHistory.list()); setHistoryOpen(false)
    } catch (error) { showError(String(error)) }
    finally { switching.current = false; if (mounted.current) setHistoryBusy(false) }
  }

  const saveSettings = async (next: Settings) => {
    const result = await api.saveSettings(next)
    applySnapshot(result)
  }
  const applySnapshot = (result: CompanionSnapshot) => {
    if (!mounted.current) return
    setSnapshot(current => mergeCompanionSnapshot(current, result)); setSettings(result.settings)
  }
  const control = async (work: () => Promise<CompanionSnapshot>) => {
    if (savingControl) return
    setSavingControl(true); setError('')
    try {
      const result = await work()
      if (!mounted.current) return
      applySnapshot(result)
    } catch (error) { showError(error instanceof Error ? error.message : String(error)) }
    finally { if (mounted.current) setSavingControl(false) }
  }
  const toggleSpeech = async () => {
    if (savingControl || !snapshot) return
    const previous = settings
    const next = { ...settings, speechEnabled: settings.speechEnabled === false }
    setSettings(next); setSavingControl(true); setError('')
    try {
      const result = await api.saveSettings(next)
      applySnapshot(result)
    } catch (error) {
      if (mounted.current) setSettings(previous)
      showError(error instanceof Error ? error.message : String(error))
    } finally { if (mounted.current) setSavingControl(false) }
  }
  const updateGroup = async (work: () => Promise<CompanionSnapshot>) => {
    setSavingControl(true)
    try { applySnapshot(await work()) }
    finally { if (mounted.current) setSavingControl(false) }
  }
  const openHistory = async () => {
    try {
      const current = savedConversation()
      if (current) await companionHistory.save(current)
      setHistoryItems(await companionHistory.list()); setHistoryOpen(true)
      setContinuous(false); voice.stop()
    } catch (error) { showError(String(error)) }
  }

  const loadModels = async (signal?: AbortSignal, refresh = false) => {
    const version = ++modelLoadVersion.current
    signal?.throwIfAborted()
    const response = await internalInferenceFetch('/v1/models', { signal, headers: refresh ? { 'X-Refresh-Free-Models': 'true' } : {} })
    if (!response.ok) throw new Error(t('companion.page.catalogHttp', { status: response.status }))
    const { data, kilo } = await response.json() as { data?: Array<{ id: string; name?: string; free?: boolean; owned_by?: unknown }>; kilo?: { stale: boolean; error?: string } }
    signal?.throwIfAborted()
    if (!Array.isArray(data) || data.some(item => !item || typeof item.id !== 'string' || !item.id.trim())) {
      throw new Error(t('companion.page.invalidCatalog'))
    }
    const ids = [...new Set(data.map(item => item.id))]
    if (mounted.current && version === modelLoadVersion.current) {
      setModels(ids)
      useModelOwners.getState().setOwners(Object.fromEntries(data.filter(item => typeof item.owned_by === 'string').map(item => [item.id, item.owned_by as string])))
      setModelNames(Object.fromEntries(data.map(item => [item.id, item.name || item.id])))
      setConfiguredFree([...new Set(data.filter(item => item.free === true && !isKiloFreeModel(item.id)).map(item => item.id))])
      setKiloModelsError(kilo?.stale ? kilo.error || t('freeModels.kiloUnavailable') : '')
    }
    return ids
  }
  const loadFreeModels = async (refresh = false) => {
    const version = ++freeModelLoadVersion.current
    setFreeModelsLoading(true)
    try {
      const catalogue = await api.openCodeModels(refresh)
      if (mounted.current && version === freeModelLoadVersion.current) setFreeCatalogue(catalogue)
      return catalogue
    } catch (failure) {
      if (mounted.current && version === freeModelLoadVersion.current) setFreeCatalogue(current => ({ ...current, stale: true, error: failure instanceof Error ? failure.message : String(failure) }))
      throw failure
    } finally { if (mounted.current && version === freeModelLoadVersion.current) setFreeModelsLoading(false) }
  }
  /**
   * Loads the companion snapshot and the chat history. A failure still leaves an empty, usable chat
   * (a missing conversation locks sending, history and the tabs) plus a Retry action.
   */
  const initialize = async () => {
    const version = ++initVersion.current
    const current = () => mounted.current && version === initVersion.current
    const retry = historyReady.current
    // A retry must not race sends, saves or conversation switches.
    if (retry) { if (busyRef.current || switching.current) return; switching.current = true; setHistoryBusy(true) }
    setHistoryError('')
    let model = liveSettings.current.model
    try {
      const result = await api.get()
      if (!current()) return
      setSnapshot(previous => mergeCompanionSnapshot(previous, result)); setSettings({ ...DEFAULT_COMPANION_SETTINGS, ...result.settings })
      model = result.settings.model
      const legacy = (mode: CompanionMode) => ({ messages: result.messages.filter(message => message.mode === mode), model: result.settings.model, promptId: scopeFor(mode, result.workspaces[0]?.id || ''), vision: 'auto' as const, thinking: 'auto' as const })
      let entry = await companionHistory.initialize(legacy('chat'), [legacy('agent')])
      // History lives in IndexedDB now; drop the migrated legacy copy so companion.json stops carrying it.
      if (result.messages.length) await api.saveMessages([])
      if (entry.promptId !== 'chat') {
        // Older versions kept Work as a conversation; Work sessions now carry it (see useWorkSessions).
        entry = await companionHistory.activeForScope('chat') || createConversation({ messages: [], model: result.settings.model, promptId: 'chat', vision: 'auto', thinking: 'auto' })
        await companionHistory.transition(entry)
      }
      // After a failed start the user may already have chatted; keep that chat and make it the active one.
      const kept = retry ? savedConversation() : null
      if (kept && conversationSummary(kept)) await companionHistory.transition(kept)
      const items = await companionHistory.list()
      if (!current()) return
      if (!kept || !conversationSummary(kept)) applyConversation(entry, result.settings.model)
      setHistoryItems(items)
      historyReady.current = true
    } catch (error) {
      console.error('[Companion] Load assistant and chat history:', error)
      if (!current()) return
      if (!live.current.conversation) applyConversation(createConversation({ messages: [], model, promptId: 'chat', vision: 'auto', thinking: 'auto' }), model)
      historyReady.current = true
      setHistoryError(error instanceof Error ? error.message : String(error))
    } finally {
      if (retry && current()) { switching.current = false; setHistoryBusy(false) }
    }
  }
  useEffect(() => {
    mounted.current = true
    let cancelled = false
    if (!api) { showError('The desktop companion bridge is unavailable. Restart the desktop application.'); return }
    void initialize()
    void loadModels().catch(error => { if (!cancelled) showError(String(error)) })
    // The model-list status below reports failures without hiding configured models.
    void loadFreeModels().catch(() => {})
    // Only a Terminal view left open needs the terminal host at startup.
    if (window.electronAPI.terminal && readView() === 'terminal') void window.electronAPI.terminal.get().then(result => {
      if (!cancelled && result.preferences.restoreOnStartup && readView() === 'terminal') setTerminalOpen(true)
    }).catch(error => { if (!cancelled) showError(String(error)) })
    return () => {
      cancelled = true; mounted.current = false
      clearTimeout(rateTimer.current)
      controller.current?.abort()
      const current = savedConversation()
      if (historyReady.current && current && !switching.current) void companionHistory.save(current).catch(error => console.error('[Companion] Save on navigation:', error))
    }
  }, [])
  useEffect(() => {
    if (!historyReady.current || busy || historyBusy) return
    const timer = setTimeout(() => {
      const current = switching.current ? null : savedConversation()
      if (current) void companionHistory.save(current).catch(error => showError(String(error)))
    }, 350)
    return () => clearTimeout(timer)
  }, [messages, input, attachments, conversation, selectedModel, busy, historyBusy, showError])
  // Follow streamed output only while the reader is at the bottom, and scroll just the message list.
  useEffect(() => {
    const list = messageList.current
    if (list && followOutput.current) list.scrollTop = list.scrollHeight
  }, [messages])
  /**
   * The list mounts again whenever the chat is shown. It opens at the newest message, or where the reader
   * left it after scrolling up; while following, it stays at the bottom when the text, the cards in it or
   * the space around it (composer, notices, approval cards, window size) change.
   */
  const attachMessageList = useCallback((list: HTMLDivElement | null) => {
    listObserver.current?.disconnect(); listObserver.current = null
    messageList.current = list
    if (!list) return
    list.scrollTop = followOutput.current ? list.scrollHeight : savedScroll.current
    const observer = new ResizeObserver(() => { if (followOutput.current) list.scrollTop = list.scrollHeight })
    observer.observe(list)
    // The message stack is always rendered (empty before the first message), so its growth is always seen.
    const stack = list.querySelector(':scope > .companion-message-stack')
    if (stack) observer.observe(stack)
    listObserver.current = observer
  }, [])
  useEffect(() => () => listObserver.current?.disconnect(), [])
  const followMessageList = (list: HTMLDivElement) => {
    const away = list.scrollHeight - list.scrollTop - list.clientHeight >= 80
    followOutput.current = !away; savedScroll.current = list.scrollTop
    setAwayFromLatest(away)
  }
  const jumpToLatest = () => {
    const list = messageList.current
    followOutput.current = true; setAwayFromLatest(false)
    if (list) list.scrollTop = list.scrollHeight
  }
  const focusComposer = () => requestAnimationFrame(() => {
    const field = composer.current
    if (!field || field.disabled) return
    field.focus()
    field.setSelectionRange(field.value.length, field.value.length)
  })
  useEffect(() => { if (mode === 'agent') page.current?.scrollIntoView({ block: 'start' }) }, [mode])
  const chatView = visible && mode === 'chat' && !terminalOpen
  const chatViewRef = useRef(chatView)
  chatViewRef.current = chatView
  // Queued terminal follow-ups wait for the current turn to end and for the chat to be shown.
  useEffect(() => { if (!busy && chatView) drainFollowUps() }, [busy, chatView]) // eslint-disable-line react-hooks/exhaustive-deps
  // The note has one place: beside this chat, or, opened from the top bar, over any other page (this page stays mounted).
  const noteHidden = useDailyNoteStore(state => state.hidden), noteOpened = useDailyNoteStore(state => state.floating)
  const { toggle: toggleNote, close: closeNote, setChat: setNoteChat } = useDailyNoteStore.getState()
  const notePlace = { hidden: noteHidden, floating: noteOpened, chat: chatView }
  const noteBeside = noteDocked(notePlace), noteOver = noteFloats(notePlace)
  useLayoutEffect(() => { setNoteChat(chatView); return () => setNoteChat(false) }, [chatView, setNoteChat])
  const dailyTodo = useDailyTodo({ api, workspaces: snapshot?.workspaces || [], messages, workspaceId: chatWorkspace.workspaceId, active: (noteBeside || noteOver) && !!snapshot, busy, onSnapshot: applySnapshot })
  const dailyNote = <DailyTodoNote key={chatWorkspace.workspaceId || 'personal'} model={dailyTodo} home={snapshot?.home} onClose={closeNote} />
  canSpeak.current = chatView
  useEffect(() => {
    if (!visible) {
      setContinuous(false); voice.stop()
      // This page stays mounted for its terminals. Portalled dialogs must not
      // retain an input lock over the page the user navigates to.
      setSettingsOpen(false); setGroupsOpen(false); setFoldersOpen(false); setRemoteFolderOpen(false)
      setOpenCodeOpen(false); setHistoryOpen(false); setBrowserId(''); setDropped(null)
    }
  }, [visible])
  // A running reply (model, tools, workspace agent, terminal tools) is not stopped when another page is shown:
  // this page stays mounted, so the reply finishes in the background and only Stop ends it. Leaving still
  // withdraws a one-shot retry offer; an offer made by a reply that finishes in the background waits for the user.
  useEffect(() => { if (!visible) clearToolRecovery() }, [visible]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (chatView) setChatUnseen(null) }, [chatView])
  const workView = mode === 'agent' && !terminalOpen
  const commandRuns = useCommandRuns(visible && workView)
  /** The Work tab shown is a commander's: no model or OpenCode settings of its own. */
  const runTab = workView && !!work.active?.command
  const focusMode = useFocusMode(visible && (workView || terminalOpen), page)
  useEffect(() => {
    if (!continuous || continuousPaused || !chatView || busy || voice.recording || voice.transcribing || voice.speaking || settingsOpen || groupsOpen || foldersOpen || openCodeOpen || historyOpen || !snapshot) return
    const timer = setTimeout(() => { void voice.startRecording() }, 650)
    return () => clearTimeout(timer)
  }, [continuous, continuousPaused, chatView, busy, voice.recording, voice.transcribing, voice.speaking, settingsOpen, groupsOpen, foldersOpen, openCodeOpen, historyOpen, snapshot])

  // Stable so memoized messages are not re-rendered by every page update.
  const speakMessage = useCallback((message: CompanionMessage, reading: 'summary' | 'full') => {
    setContinuous(false)
    void voiceRef.current.speak(message.content, reading, message.model || live.current.selectedModel)
  }, [])
  const stop = () => { setContinuousPaused(true); voice.stop(); controller.current?.abort(); if (continuous) setNotice(t('companion.page.continuousPaused')) }

  /**
   * `draft` replaces the composer text (a spoken send command); attachments are sent and cleared as with the Send button.
   * `again` answers an earlier question once more (Regenerate): the answers after it are replaced and the composer is kept.
   */
  const send = async (spoken?: string, recovery?: { candidate: ToolRecoveryCandidate; model: string }, draft?: string, again?: { question: CompanionMessage }) => {
    // Text from the composer (typed, or a spoken send command) goes with its attached files; files alone get a default request.
    const composed = spoken === undefined && !recovery && !again
    const text = recovery ? recovery.candidate.prompt : again ? again.question.content
      : (spoken ?? draft ?? input).trim() || (composed && attachments.length ? t('chat.defaultAttachmentPrompt') : '')
    if (!text) return
    if (mode !== 'chat' || busyRef.current || switching.current || savingControl || settingsOpen || groupsOpen || foldersOpen || openCodeOpen || historyOpen || !historyReady.current || !snapshot) {
      if (spoken !== undefined && !recovery) setInput(current => [current, text].filter(Boolean).join(' '))
      else if (draft !== undefined && !recovery) setInput(draft)
      setNotice(t('companion.page.sendUnavailable'))
      return
    }
    if (recovery && (recoveryRef.current !== recovery.candidate || !recovery.model || recovery.model === recovery.candidate.sourceModel)) return
    // The question to answer again, and the messages before it (the history of that turn).
    const questionIndex = again ? messages.findIndex(message => message.id === again.question.id) : -1
    if (again && questionIndex < 0) return
    const attached = composed ? attachments.map(attachedFileBlock).join('') : ''
    const prompt = text + attached
    if (prompt.length > 2_000_000) { showError(t('companion.page.messageTooLong')); return }
    voice.stop()
    if (settings.speechEnabled !== false && settings.autoSpeak && settings.ttsMode !== 'api') {
      void api.warmupSpeech().catch(error => console.warn('[Voice] Background preparation:', error))
    }
    busyRef.current = true; setBusy(true); setError(''); setChatUnseen(null)
    clearToolRecovery()
    if (recovery) { setContinuous(false); setNotice('') }
    const request = new AbortController()
    controller.current = request
    const previous = again ? messages.slice(0, questionIndex) : messages
    const conversationId = conversation?.conversationId || ''
    const requestActive = () => mounted.current && !request.signal.aborted && controller.current === request && live.current.conversation?.conversationId === conversationId
    const requestModel = recovery?.model || selectedModel
    const chosenEngine: ChatEngine = recovery?.candidate.engine ?? chatEngine
    // Chat-only turns that need workspace tools run in OpenCode v2.
    const engine: AgentEngine = chosenEngine === 'claude' ? 'claude' : 'opencode'
    const workspace = recovery?.candidate.workspace || chatWorkspace
    const systemPrompt = recovery?.candidate.systemPrompt ?? settings.persona
    const history = recovery?.candidate.history || previous.filter(message => message.mode === 'chat' && message.content.trim()).slice(-80).map(({ role, content }) => ({ role, content }))
    const user: CompanionMessage = again?.question || { id: crypto.randomUUID(), role: 'user', content: prompt, mode: 'chat', createdAt: Date.now() }
    const answer: CompanionMessage = { id: crypto.randomUUID(), role: 'assistant', content: '', mode: 'chat', createdAt: Date.now(), ...(requestModel ? { model: requestModel } : {}), ...(recovery ? { retryOf: recovery.candidate.answerId } : {}) }
    let output = ''
    let answerAdded = false
    let failed = false
    let observedToolCount = 0
    let observedPermissionCount = 0
    const validateRecovery = (current: CompanionSnapshot) => {
      if (!recovery) return undefined
      // Settings can change in another window. Compare both the renderer and fresh store.
      if (current.settings.persona !== systemPrompt || liveSettings.current.persona !== systemPrompt || previous.at(-1)?.id !== recovery.candidate.answerId) {
        throw new Error(t('companion.page.personaChanged'))
      }
      return createToolRecoveryRetryInput(recovery.candidate, { model: recovery.model, conversationId,
        workspace: chatWorkspace, systemPrompt: liveSettings.current.persona, snapshot: current })
    }
    // Streamed text is applied a few times a second, less often while the chat is not on screen (lib/streamText);
    // flushText() applies the rest synchronously.
    const streamed = createTextThrottle(content => {
      if (requestActive()) setMessages(current => current.map(message => message.id === answer.id ? { ...message, content } : message))
    }, () => streamTextInterval(chatViewRef.current))
    const flushText = streamed.flush
    const update = (content: string) => { output = content; streamed.push(content) }
    try {
      if (recovery) {
        const current = await api.get({ assets: false })
        if (!requestActive()) return
        try { validateRecovery(current) }
        catch { applySnapshot(current); setNotice(t('companion.page.contextChanged')); return }
        setSelectedModel(recovery.model)
      }
      if (!requestActive()) return
      followOutput.current = true; setAwayFromLatest(false)
      setMessages(current => {
        if (!again) return [...current, ...(!recovery ? [user] : []), answer]
        // Regenerate: the question stays, the answers after it give way to the new one.
        const at = current.findIndex(message => message.id === user.id)
        return at < 0 ? [...current, answer] : [...current.slice(0, at + 1), answer]
      })
      answerAdded = true
      if (composed) { setInput(''); setAttachments([]) }
      const freeModel = requestModel.startsWith('opencode-free/')
      if (engine === 'claude' && freeModel) throw new Error(copy.claudeModelsOnly)
      const ids = freeModel ? [] : await loadModels(request.signal)
      if (!requestActive()) return
      const model = requestModel || ids[0]
      // Preserve the user's model; checking its route never substitutes another model.
      if (!model) throw new Error(copy.noModels)
      const config = await window.electronAPI.config.get()
      if (!requestActive()) return
      if (!freeModel) {
        if (!peekPreverify(model)?.ok) setModelVerifying(true)
        const response = await internalInferenceFetch('/v1/models/verify', {
          method: 'POST', signal: AbortSignal.any([request.signal, AbortSignal.timeout((config.requestTimeout || 120000) * 2 + 10000)]), body: JSON.stringify({ model, recover: false }),
        })
        const verification = await response.json() as { model?: string; verified?: boolean; skipped?: boolean; recovered?: boolean; error?: { message?: string } }
        if (!requestActive()) return
        if (!response.ok || (!verification.verified && !verification.skipped) || verification.model !== model || verification.recovered === true) throw new Error(verification.error?.message || t('companion.page.modelUnavailable'))
        setModelVerifying(false)
        if (!recovery) modelCheck.report(true, undefined, verification.skipped)
      }
      if (model !== selectedModel) {
        setSelectedModel(model)
        // The conversation persists the explicit retry model. Do not overwrite settings
        // from another window with the snapshot captured before route verification.
        if (!recovery) await saveSettings({ ...liveSettings.current, model })
      }
      if (!requestActive()) return
      setMessages(current => current.map(message => message.id === answer.id ? { ...message, model } : message))
      const brainAccess = live.current.conversation?.terminalAccess
      // OpenCode's free tier answers only the OpenCode program (requests through the proxy get 429 "Free models work in
      // OpenCode"), and that program cannot call terminal tools: such turns run there with a read-only terminal snapshot.
      // These turns run inside OpenCode; the terminal tools reach it through the app's MCP bridge under this grant.
      let terminalTurn: { grant: string; system: string } | undefined
      if (brainAccess?.enabled && !recovery && freeModel) {
        const grant = await brain.grantId()
        const all = await window.electronAPI.supervisor.list()
        const shared = brainAccess.scope === 'all' ? all : all.filter(terminal => brainAccess.scope.includes(terminal.id))
        if (!requestActive()) return
        terminalTurn = { grant, system: terminalBrainPrompt(shared, brainAccess.mode, undefined, 'dailyworkmate_') }
      }
      if (brainAccess?.enabled && !recovery && !freeModel) {
        const supervisor = window.electronAPI.supervisor
        const grantId = await brain.grantId()
        const all = await supervisor.list()
        const shared = brainAccess.scope === 'all' ? all : all.filter(terminal => brainAccess.scope.includes(terminal.id))
        const scope = workspace.workspaceId && snapshot ? describeWorkScope(snapshot, workspace) : undefined
        if (!requestActive()) return
        const runWorkspaceTask = async (task: string, signal: AbortSignal) => {
          const current = await api.get({ assets: false })
          applySnapshot(current)
          if (engine === 'claude' ? !current.claudeCode?.available : !current.runtimeAvailable) throw new Error(engine === 'claude' ? copy.claudeMissing : copy.runtimeMissing)
          const identity = chatWorkspaceIdentity(current, workspace, model, systemPrompt, engine)
          const saved = live.current.conversation
          const result = await workspaceAgent.execute({ ...workspace, model, prompt: task, systemPrompt, history, ...(engine === 'claude' ? { engine } : {}),
            // A regenerated answer starts a new agent session from the text history: the old one holds the replaced answer.
            sessionId: !again && saved?.agentWorkspaceAccess === identity ? saved.agentSessionId || '' : '' }, { signal, onUpdate: value => {
            if (value.sessionId) setConversation(item => item?.conversationId === conversationId ? { ...item, ...workspaceStateFields(workspace), agentSessionId: value.sessionId, agentWorkspaceAccess: identity } : item)
          } })
          if (result.error) throw new Error(result.error)
          return result.text || t('companion.page.noText')
        }
        // Kilo free models and configured models run through the internal proxy route; models without tool calling are refused.
        const answer2 = await runBrainTurn({ model, history, prompt, grantId, signal: request.signal, supervisor, fetch: internalInferenceFetch,
          system: [systemPrompt, terminalBrainPrompt(shared, brainAccess.mode, scope?.name)].filter(Boolean).join('\n\n'),
          ...(scope ? { workspaceAgent: runWorkspaceTask } : {}), onText: update,
          onTools: tools => { if (requestActive()) setMessages(current => current.map(message => message.id === answer.id ? { ...message, tools, toolStatus: tools.length ? 'used' : 'none' } : message)) },
          describe: (name, args) => t('terminalBrain.tools.' + name, { terminal: typeof args.terminal === 'string' ? args.terminal : Array.isArray(args.terminals) ? args.terminals.join(', ') : '', defaultValue: name }) })
          .catch(failure => { throw /does not support tools|tool[s_ ]*(?:calling|use)?[^.]{0,40}not supported/i.test(String(failure instanceof Error ? failure.message : failure)) ? new Error(t('terminalBrain.noTools', { model })) : failure })
        if (!requestActive()) return
        update(answer2.text)
        if (canSpeak.current && liveSettings.current.autoSpeak && answer2.text) void voice.speak(answer2.text, liveSettings.current.readingMode, model).catch(failure => {
          if (mounted.current) showError(failure instanceof Error ? failure.message : String(failure))
        })
        return
      }
      if (chosenEngine === 'chat' && !freeModel && !recovery) {
        const handedOff = await chatDirectly({ model, prompt, systemPrompt, history, workspace, config, signal: request.signal, onText: update })
        if (!requestActive()) return
        if (!handedOff) {
          if (canSpeak.current && liveSettings.current.autoSpeak && output) void voice.speak(output, liveSettings.current.readingMode, model).catch(failure => {
            if (mounted.current) showError(failure instanceof Error ? failure.message : String(failure))
          })
          return
        }
        update('')
        setNotice(t('companion.page.handedToWork'))
      }
      const currentWorkspace = await api.get({ assets: false })
      if (!requestActive()) return
      applySnapshot(currentWorkspace)
      const retryInput = validateRecovery(currentWorkspace)
      if (engine === 'claude' ? !currentWorkspace.claudeCode?.available : !currentWorkspace.runtimeAvailable) throw new Error(engine === 'claude' ? copy.claudeMissing : copy.runtimeMissing)
      const access = chatWorkspaceIdentity(currentWorkspace, workspace, model, systemPrompt, engine)
      const result = await workspaceAgent.execute(retryInput || {
        ...workspace, model, prompt, history, ...(engine === 'claude' ? { engine } : {}),
        // The session identity (`access`) keeps the base system prompt, so terminal rules never start a new session.
        systemPrompt: terminalTurn ? [systemPrompt, terminalTurn.system].filter(Boolean).join('\n\n') : systemPrompt,
        ...(terminalTurn ? { terminalGrant: terminalTurn.grant } : {}),
        // A regenerated answer starts a new agent session from the text history: the old one holds the replaced answer.
        sessionId: !again && conversation?.agentWorkspaceAccess === access ? conversation.agentSessionId || '' : '',
      }, {
        signal: request.signal,
        onUpdate: value => {
          if (!requestActive()) return
          observedToolCount += value.tools.length
          observedPermissionCount += value.permissions.length
          update(value.text)
          setMessages(current => current.map(message => message.id === answer.id ? { ...message, tools: value.tools, toolStatus: value.tools.length ? 'used' : 'none' } : message))
          if (value.sessionId) setConversation(current => current?.conversationId === conversationId ? { ...current, ...workspaceStateFields(workspace), agentSessionId: value.sessionId, agentWorkspaceAccess: access } : current)
        },
      })
      if (result.error) throw new Error(result.error)
      if (!requestActive()) return
      if (!recovery) {
        const candidate = createToolRecoveryCandidate({ conversationId, userId: user.id, answerId: answer.id, sourceModel: model,
          prompt, history, workspace, systemPrompt, workspaceAccess: access, engine }, { text: result.text, error: result.error,
          aborted: request.signal.aborted, running: result.running, toolCount: observedToolCount, permissionCount: observedPermissionCount })
        recoveryRef.current = candidate
        setToolRecovery(candidate)
        if (candidate) setContinuousPaused(true)
      }
      // Generation is complete; speech owns its own cancellation and activity state.
      // Do not hold the chat busy while summarizing, synthesizing or playing audio.
      if (requestActive() && canSpeak.current && liveSettings.current.autoSpeak && output) {
        void voice.speak(output, liveSettings.current.readingMode, model).catch(failure => {
          if (mounted.current) showError(failure instanceof Error ? failure.message : String(failure))
        })
      }
    } catch (error) {
      flushText()
      if (requestActive()) {
        const message = error instanceof Error ? error.message : String(error)
        failed = true
        setContinuousPaused(true)
        if (answerAdded) setMessages(items => items.map(item => item.id === answer.id ? { ...item, error: message } : item))
        else showError(message)
      }
    } finally {
      flushText()
      if (mounted.current && controller.current === request) {
        // Stop (or Esc) keeps the answer, marked as stopped, even before its first word: the question keeps a visible
        // outcome and can be regenerated. Other replies that ended without text, an error or tools are dropped.
        if (request.signal.aborted && answerAdded) setMessages(current => current.map(message => message.id === answer.id ? { ...message, status: 'stopped' } : message))
        else if (!output) setMessages(current => current.filter(message => message.id !== answer.id || message.error || message.tools?.length))
        setBusy(false); setModelVerifying(false)
        // Finished while another view or page was shown: mark the Chat tab and the sidebar, and notify
        // when the window is in the background (the main process skips the notification while it is focused).
        const unseen = unseenReply({ chatShown: chatViewRef.current, aborted: request.signal.aborted, answered: answerAdded, failed })
        if (unseen) {
          setChatUnseen(unseen)
          void window.electronAPI.supervisor?.notify(liveSettings.current.name || copy.title, t('companion.page.background.' + unseen))
            .catch(error => console.error('[Companion] Background reply notification:', error))
        }
      }
      if (controller.current === request) { busyRef.current = false; controller.current = null }
    }
  }
  sendRef.current = send
  // A transcript that starts or ends with a send word (发送, 运行, send, run, …) is sent at once (lib/voiceSend).
  transcriptRef.current = spoken => {
    const command = voiceSend(spoken)
    if (!command.send) {
      // Punctuation alone ("." from a clipped or silent recording) is not speech.
      if (!command.text) setNotice(copy.noSpeech)
      else if (continuous) void send(command.text)
      else setInput(current => [current, command.text].filter(Boolean).join(' '))
      return
    }
    if (continuous && command.text) { void send(command.text); return }
    const draft = [live.current.input, command.text].filter(part => part.trim()).join(' ')
    if (!draft) { setNotice(t('companion.page.voiceNothingToSend')); return }
    void send(undefined, undefined, draft)
  }
  // Live recognition: each final segment goes into the composer at once. A send word at the end of a segment sends
  // right away; one at the start, and continuous voice, decide when the utterance ends, so a pause never sends half.
  liveVoiceRef.current = event => {
    const utterance = liveUtterance.current
    if (event.type === 'start') { liveUtterance.current = { base: live.current.input, spoken: '' }; return }
    if (event.type === 'segment') {
      const command = voiceSend(event.text)
      if (command.send && command.at === 'end') {
        liveUtterance.current = { base: '', spoken: '' }
        const draft = joinSpeech(live.current.input.trim(), command.text)
        if (!draft.trim()) { setNotice(t('companion.page.voiceNothingToSend')); voice.stop(); return }
        void send(undefined, undefined, draft)
        return
      }
      if (!command.text) return
      utterance.spoken = joinSpeech(utterance.spoken, event.text)
      setInput(current => joinSpeech(current, event.text))
      return
    }
    if (event.type === 'utterance') {
      // The whole utterance recognized at once replaces its phrases, unless the text was edited meanwhile. Compared
      // inside the update: the last phrase may arrive in the same moment and not be rendered yet.
      if (!utterance.spoken) return
      const shown = joinSpeech(utterance.base, utterance.spoken)
      const whole = joinSpeech(utterance.base, event.text)
      utterance.spoken = event.text
      setInput(current => current === shown ? whole : current)
      return
    }
    const spoken = utterance.spoken
    liveUtterance.current = { base: '', spoken: '' }
    if (!spoken || event.reason === 'cancelled' || event.reason === 'error') return
    const command = voiceSend(spoken)
    if (command.send) void send(undefined, undefined, joinSpeech(utterance.base.trim(), command.text))
    else if (continuous) void send(undefined, undefined, joinSpeech(utterance.base.trim(), spoken))
  }

  /**
   * Answer from the model without an agent. With a workspace connected, the model gets one tool that
   * hands the turn to OpenCode v2; returns true when it used it. Models that reject tools are asked again without it.
   */
  const chatDirectly = async ({ model, prompt, systemPrompt, history, workspace, config, signal, onText }: {
    model: string; prompt: string; systemPrompt: string; history: Array<{ role: 'user' | 'assistant'; content: string }>
    workspace: typeof chatWorkspace; config: Awaited<ReturnType<typeof window.electronAPI.config.get>>; signal: AbortSignal; onText: (text: string) => void
  }): Promise<boolean> => {
    const info = workspace.workspaceId && snapshot ? describeWorkScope(snapshot, workspace) : undefined
    const handoff = info ? '\n\nThe user connected the workspace "' + info.name + '" (' + info.paths.join(', ') + '). You cannot see its files yourself. When answering needs reading, searching or changing files there, or running commands, call ' + HANDOFF_TOOL + ' instead of guessing.' : ''
    const request = (tools: boolean) => fetchWithHeaderTimeout('/v1/chat/completions', {
      // The user picked this model; routing rules must not replace it.
      method: 'POST', signal, headers: { 'X-DailyWorkMate-Model-Selection': 'explicit' },
      body: JSON.stringify({ model, stream: true,
        messages: [...(systemPrompt || handoff ? [{ role: 'system', content: systemPrompt + (tools ? handoff : '') }] : []), ...history, { role: 'user', content: prompt }],
        ...(tools ? { tool_choice: 'auto', tools: [{ type: 'function', function: { name: HANDOFF_TOOL,
          description: 'Hand this request to the workspace agent, which can read, search and edit files in the connected workspace and run commands there.',
          parameters: { type: 'object', properties: { reason: { type: 'string', description: 'What needs the workspace' } }, required: ['reason'] } } }] } : {}) }),
    }, (config.requestTimeout || 120000) + 10000, internalInferenceFetch)
    const read = async (tools: boolean) => {
      let text = '', handedOff = false
      await readChatCompletionStream(await request(tools), delta => {
        if (delta.toolCalls?.includes(HANDOFF_TOOL)) handedOff = true
        if (delta.content && !handedOff) { text += delta.content; onText(text) }
      })
      return handedOff
    }
    if (!info) return read(false)
    try { return await read(true) }
    catch (error) {
      if (signal.aborted || !/HTTP 4\d\d/.test(String(error)) || !/tool/i.test(String(error))) throw error
      onText('')
      return read(false)
    }
  }

  const openFolder = async (id: string, relativePath = '') => {
    setContinuous(false); voice.stop()
    setBrowserId(id); setFileBusy(true); setError('')
    try { const entries = await api.listFiles(id, relativePath); setFiles(entries); setFolderPath(relativePath) }
    catch (error) { showError(String(error)) }
    finally { setFileBusy(false) }
  }
  const refreshModels = async () => {
    setConnecting(true); setError('')
    try {
      const results = await Promise.allSettled([loadModels(undefined, true), loadFreeModels(true)])
      const ids = results[0].status === 'fulfilled' ? results[0].value : []
      const free = results[1].status === 'fulfilled' ? results[1].value.models : []
      if (!ids.length && !free.length) {
        if (results[0].status === 'rejected') throw results[0].reason
        if (results[1].status === 'rejected') throw results[1].reason
        showError(copy.noModels)
      }
      if (!selectedModel && ids.length) setSelectedModel(ids[0])
    } catch (error) { showError(String(error)) }
    finally { if (mounted.current) setConnecting(false) }
  }
  // In Work the model picker belongs to the open session (or to the next new one).
  const workModels = useMemo(() => [...new Set([...models, ...freeCatalogue.models.map(item => item.id)])], [models, freeCatalogue.models])
  const shownModel = workView ? work.active?.model ?? work.model : selectedModel
  // In Terminal the picker sets the default model (used by chat and passed to new Work sessions).
  const chooseModel = async (model: string) => {
    if (!model) return
    if (workView) {
      const sessionId = work.active?.id
      if (sessionId && !await confirm(t('companion.page.changeModelConfirm'))) return
      work.setModel(model, sessionId)
    } else setSelectedModel(model)
    setError(''); setNotice('')
  }
  const modelCheck = useModelPreverification(shownModel, !!snapshot && models.length > 0)
  const state: AvatarState = voice.recording ? 'listening' : voice.speaking ? 'speaking' : busy ? 'thinking' : voice.transcribing ? 'thinking' : 'idle'
  const replyPhase = busy && workspaceAgent.running ? workspaceAgent.snapshot?.phase : undefined
  // A terminal send waiting for the user is the usual reason a turn stands still; say so instead of "waiting for a reply".
  const pendingApproval = brain.approvals.find(request => request.conversationId === conversation?.conversationId)
  const pendingPermission = workspaceAgent.running && !!workspaceAgent.snapshot?.permissions.length
  const chatActivity = assistantActivity({ busy, waiting: !!pendingApproval || pendingPermission, unseen: chatUnseen })
  // The Chat tab marks a reply only while another view is shown; in the chat the reply itself shows its progress.
  const chatTabActivity: ActivityState = chatView ? 'idle' : chatActivity
  const setSidebarActivity = useAssistantActivity(state => state.setState)
  useEffect(() => { setSidebarActivity(chatActivity) }, [chatActivity, setSidebarActivity])
  useEffect(() => () => setSidebarActivity('idle'), [setSidebarActivity])
  // Shown above the composer, and above Work or Terminal while the reply runs in the background.
  const approvalCards = <>
    {pendingPermission && <WorkspaceAgentStatus snapshot={{ ...workspaceAgent.snapshot!, tools: [] }} onReply={workspaceAgent.reply} />}
    {brain.approvals.filter(request => request.conversationId === conversation?.conversationId).map(request => <TerminalApprovalCard key={request.id} request={request} onDecide={decision => brain.approve(request.id, decision)} />)}
  </>
  const waitingText = pendingApproval ? t('terminalBrain.approval.waiting', { ref: pendingApproval.terminal.ref })
    : modelVerifying ? t('companion.page.verifyingModel')
    : replyPhase === 'thinking' ? t('companion.page.thinking')
    : replyPhase === 'tool' ? t('companion.page.runningTools')
    : replyPhase === 'responding' ? t('companion.page.generating') : copy.waiting
  const locked = busy || voice.recording || voice.transcribing || connecting || savingControl || historyBusy || !conversation
  /** Regenerate on the last answer: its question is answered again with the model selected now. */
  const regenerate = () => {
    if (locked) return
    if (messages[messages.length - 1]?.role !== 'assistant') return
    let question: CompanionMessage | undefined
    for (let index = messages.length - 2; index >= 0 && !question; index--) if (messages[index].role === 'user') question = messages[index]
    if (!question) return
    setNotice('')
    void send(undefined, undefined, undefined, { question })
  }
  /** Edit on a question: it goes back into the composer, and it and the messages after it leave the chat. */
  const editMessage = async (id: string) => {
    if (locked || busyRef.current || switching.current) return
    const index = messages.findIndex(message => message.id === id)
    const message = messages[index]
    if (!message || message.role !== 'user') return
    const later = messages.length - index - 1
    // Its own answer is expected to go; later turns and an unsent draft are worth a question first.
    const removes = later > 1, replaces = !!input.trim() || attachments.length > 0
    const warning = removes && replaces ? t('companion.message.editRemovesBoth', { count: later })
      : removes ? t('companion.message.editRemovesLater', { count: later }) : replaces ? t('companion.message.editReplacesDraft') : ''
    if (warning && !await confirm(warning)) return
    if (!mounted.current || busyRef.current || switching.current || !live.current.messages.some(item => item.id === id)) return
    const { text, files } = splitAttachedFiles(message.content)
    clearToolRecovery(); workspaceAgent.reset()
    setContinuous(false); voice.stop()
    followOutput.current = true; setAwayFromLatest(false)
    setMessages(current => { const at = current.findIndex(item => item.id === id); return at < 0 ? current : current.slice(0, at) })
    setInput(text)
    setAttachments(files.slice(0, MAX_ATTACHMENTS).map(file => ({ ...file, size: new TextEncoder().encode(file.content).length })))
    // The agent's own session still holds the removed turns: the next message starts a new one from the text history.
    setConversation(current => current ? { ...current, agentSessionId: '', agentWorkspaceAccess: '' } : current)
    setError(''); setNotice('')
    focusComposer()
  }
  // Stable for the memoized messages; they call the current handlers.
  const regenerateRef = useRef(regenerate)
  regenerateRef.current = regenerate
  const editRef = useRef(editMessage)
  editRef.current = editMessage
  const onRegenerate = useCallback(() => regenerateRef.current(), [])
  const onEdit = useCallback((id: string) => { void editRef.current(id) }, [])
  const avatarVisible = settings.avatarVisible !== false
  const speechEnabled = settings.speechEnabled !== false
  const prepareWorkTerminal = async (model: string) => {
    if (!isVerifiableModel(model)) return
    await loadModels()
    // An explicit connection/restart must retry a failed route, not replay its two-minute cache.
    if (peekPreverify(model)?.ok === false) clearPreverifyCache(model)
    // Check only the requested model's route when connecting a work session.
    const result = await preverifyModel(model)
    if (!result.ok) throw new Error(result.error || t('companion.page.verificationFailed'))
  }
  const showView = (view: View) => {
    // A running reply continues in the background; its progress shows on the Chat tab. A retry offer is withdrawn.
    if (view !== 'chat') { clearToolRecovery(); setContinuous(false); voice.stop() }
    setError(''); setNotice('')
    setTerminalOpen(view === 'terminal')
    if (view === 'chat' || view === 'agent') setMode(view)
    saveView(view)
  }
  const openRemoteTerminal = async (workspace: RemoteWorkspace) => {
    const id = crypto.randomUUID()
    setFoldersOpen(false); showView('terminal')
    try { await window.electronAPI.terminal.create({ id, kind: 'ssh', profile: workspace.hostId, directory: workspace.path, cols: 100, rows: 30 }); setCreatedTerminalId(id) }
    catch (error) { showError(String(error)) }
  }
  const openFolders = () => { setContinuous(false); voice.stop(); setFoldersOpen(true) }
  /** Adds files after those already attached (at most MAX_ATTACHMENTS); the same file twice is kept once. */
  const addAttachments = (files: ComposerFile[]) => {
    const merged = [...live.current.attachments, ...files].filter((file, index, all) => all.findIndex(other => other.name === file.name && other.content === file.content) === index)
    if (merged.length > MAX_ATTACHMENTS) setNotice(t('companion.page.attachLimit', { count: MAX_ATTACHMENTS }))
    const next = merged.slice(0, MAX_ATTACHMENTS)
    live.current = { ...live.current, attachments: next }
    setAttachments(next)
  }
  /** Files from the picker, a drop or the clipboard: UTF-8 text up to 512 KiB each. Others are named in one notice. */
  const attachFiles = async (files: File[]) => {
    const accepted: ComposerFile[] = [], refused: string[] = []
    for (const file of files) {
      const name = file.name || t('companion.page.pastedFile')
      if (file.type.startsWith('image/')) { refused.push(t('companion.page.attachImage', { name })); continue }
      if (file.size > ATTACHMENT_BYTES) { refused.push(t('companion.page.attachTooLarge', { name })); continue }
      try {
        const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await file.arrayBuffer())
        if (content.includes('\0')) throw new Error('binary')
        accepted.push({ name, content, size: file.size })
      } catch { refused.push(t('companion.page.attachNotText', { name })) }
    }
    if (!mounted.current) return
    if (accepted.length) addAttachments(accepted)
    if (refused.length) setNotice(refused.join(' '))
  }
  // The view tabs are disabled for the same reasons: a recording, or a conversation still loading. A running reply goes on.
  const boardLocked = voice.transcribing || historyBusy || !conversation
  /** Show the Terminal or Work tab an agent runs in. */
  const openAgent = (card: AgentCard) => {
    if (boardLocked) { showError(t('agentBoard.openBusy')); return }
    lastBoardCard.current = card.id
    // An agent a commander tab started opens in that tab.
    if (card.task?.run.startsWith(COMMANDER_RUN)) {
      const session = card.task.run.slice(COMMANDER_RUN.length)
      if (!work.open.some(item => item.id === session)) { showError(t('agentBoard.gone')); return }
      showView('agent'); work.activate(session); setCommanderFocus({ session, worker: card.task.task, nonce: Date.now() }); setRevealWork(Date.now())
      return
    }
    // A commander's card opens its run; a task's terminal opens the task in its run.
    const run = card.run ? { run: card.run, task: '' } : card.task
    if (run) { showView('agent'); setRunFocus({ ...run, nonce: Date.now() }); setRevealWork(Date.now()) }
    else if (card.workSession) {
      if (!work.open.some(session => session.id === card.workSession)) { showError(t('agentBoard.gone')); return }
      showView('agent'); work.activate(card.workSession); setRevealWork(Date.now())
    } else if (card.source === 'shell') {
      showView('terminal'); setRevealTerminal({ id: card.id, nonce: Date.now() })
    } else showError(t('agentBoard.gone'))
  }
  const jumpRef = useRef<() => void>(() => undefined)
  jumpRef.current = () => { const card = board.next(lastBoardCard.current); if (card) openAgent(card) }
  useEffect(() => {
    if (!visible || !board.available) return
    // Capture phase: the shortcut must not reach a focused terminal.
    const onKey = (event: KeyboardEvent) => { if (!isBoardShortcut(event)) return; event.preventDefault(); event.stopPropagation(); jumpRef.current() }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [visible, board.available])
  const chooseChatWorkspace = (selection: ChatWorkspaceSelection) => {
    if (busyRef.current || switching.current) return
    if (recoveryRef.current) { clearToolRecovery(); setNotice(t('companion.page.workspaceChanged')) }
    workspaceAgent.reset()
    setConversation(current => current ? { ...current, ...workspaceStateFields(selection), agentSessionId: '', agentWorkspaceAccess: '' } : current)
  }
  const chooseTerminalAccess = (access: TerminalAccessSettings) => {
    if (busyRef.current || switching.current) return
    setConversation(current => current ? { ...current, terminalAccess: access } : current)
  }
  // While the window is in the background, a new approval request also raises a desktop notification (main skips it when focused).
  const notifiedApprovals = useRef(new Set<string>())
  useEffect(() => {
    for (const request of brain.approvals) {
      if (request.conversationId !== conversation?.conversationId || notifiedApprovals.current.has(request.id)) continue
      notifiedApprovals.current.add(request.id)
      void window.electronAPI.supervisor?.notify(t('terminalBrain.approval.notifyTitle'), t('terminalBrain.approval.title', { ref: request.terminal.ref, name: request.terminal.name }))
        .catch(error => console.error('[Terminal brain] Notification:', error))
    }
  }, [brain.approvals, conversation?.conversationId, t])
  const toggleWatch = (id: string) => chooseTerminalAccess({ ...terminalAccess, watch: terminalAccess.watch.includes(id) ? terminalAccess.watch.filter(item => item !== id) : [...terminalAccess.watch, id] })
  /** A watched terminal finished, failed or waits for the user: tell the user, and follow up if asked to. */
  watchRef.current = event => {
    const access = live.current.conversation?.terminalAccess
    if (!access?.enabled || access.follow === 'off') return
    const terminal = event.terminal
    const state = terminal.waitingFor ? t('terminalBrain.waitingFor.' + terminal.waitingFor) : t('terminalBrain.activity.' + terminal.activity)
    const line = t('terminalBrain.event', { ref: terminal.ref, name: terminal.name, state })
    setNotice(line)
    void window.electronAPI.supervisor.notify(t('terminalBrain.notifyTitle'), line).catch(error => console.error('[Terminal brain] Notification:', error))
    if (access.follow !== 'auto') return
    followQueue.current = [...followQueue.current.filter(item => item.terminal.id !== terminal.id), event]
    drainFollowUps()
  }
  /** Automatic follow-up turns run one at a time, only in the chat view, within the hourly budget. */
  const drainFollowUps = () => {
    const access = live.current.conversation?.terminalAccess
    if (!followQueue.current.length || !access?.enabled || access.follow !== 'auto' || busyRef.current || !chatViewRef.current) return
    const now = Date.now()
    followTimes.current = followTimes.current.filter(time => now - time < 3600_000)
    if (followTimes.current.length >= access.budget) {
      followQueue.current = []
      setConversation(current => current?.terminalAccess ? { ...current, terminalAccess: { ...current.terminalAccess, follow: 'notify' } } : current)
      setNotice(t('terminalBrain.budgetUsed'))
      return
    }
    const events = followQueue.current
    followQueue.current = []
    followTimes.current = [...followTimes.current, now]
    void sendRef.current(t('terminalBrain.followPrompt', { events: events.map(item => item.terminal.ref + ' (' + item.terminal.name + '): ' + (item.terminal.waitingFor ? 'waiting for ' + item.terminal.waitingFor : item.terminal.activity)).join('; ') }))
  }
  const chooseChatEngine = (engine: ChatEngine) => {
    if (busyRef.current || switching.current || engine === chatEngine) return
    if (recoveryRef.current) clearToolRecovery()
    workspaceAgent.reset(); setError('')
    // Each engine keeps its own native sessions; switching starts a new one with the text history.
    setConversation(current => current ? { ...current, agentEngine: engine === 'opencode' ? undefined : engine, agentSessionId: '', agentWorkspaceAccess: '' } : current)
  }
  /** Open a Work session in a folder chosen from Folder access. */
  const openWorkSession = (scope: WorkScope) => {
    setFoldersOpen(false); showView('agent')
    if (!work.create(scope, work.model)) showError(copy.workSessionLimit)
  }
  // A commander's tab has no folder of its own; the button then shows how many folders there are.
  const activeInfo = workView && work.active && !work.active.command ? describeWorkScope(snapshot, work.active) : undefined
  const freeModelScope = workView ? activeInfo : chatView && workspaceEnabled ? describeWorkScope(snapshot, chatWorkspace) : undefined
  const accessLabel = (access: 'edit' | 'read' | 'mixed') => access === 'edit' ? copy.accessEdit : access === 'mixed' ? copy.accessMixed : copy.accessRead
  const folderSummary = activeInfo ? activeInfo.name + ' · ' + accessLabel(activeInfo.access) : copy.folderAccess + ' · ' + (snapshot?.workspaces.length || 0)
  const sessionCounts = work.open.reduce<Record<string, number>>((counts, session) => {
    const key = session.groupId && session.accessScope === 'group' ? 'group:' + session.groupId : 'folder:' + session.workspaceId
    return { ...counts, [key]: (counts[key] || 0) + 1 }
  }, {})
  // A tab mark shows "needs you" when an agent there waits, even while another one works.
  // Runs without an open tab count too: a plan to approve, or a report not seen yet.
  const workTabActivity: ActivityState = boardStates.workWaiting ? 'waiting' : combineActivity([workActivity, commandRuns.activity])
  const terminalTabActivity: ActivityState = boardStates.terminalWaiting ? 'waiting' : terminalActivity
  const voiceControls = <>
    <div className="flex flex-wrap justify-center gap-x-5 gap-y-3 text-xs text-[var(--text-muted)]">
      <label className="flex items-center gap-2"><input type="checkbox" checked={settings.autoSpeak} disabled={locked || !snapshot || !speechEnabled} onChange={event => { void control(() => api.saveSettings({ ...settings, autoSpeak: event.target.checked })) }} />{copy.autoSpeak}</label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={continuous} disabled={!snapshot || settingsOpen || groupsOpen || openCodeOpen || historyOpen} onChange={event => {
        if (event.target.checked && settings.sttMode === 'api' && !settings.stt.baseUrl) { showError(copy.noStt); return }
        setError(''); setContinuousPaused(false); setContinuous(event.target.checked)
        if (!event.target.checked) voice.stop()
      }} />{copy.continuous}</label>
    </div>
    <div className="companion-playback-controls">
      <label className="companion-field">{copy.rate} · {settings.speechRate.toFixed(1)}×<input aria-label={copy.rate} type="range" min="0.5" max="2" step="0.1" value={settings.speechRate} disabled={locked || voice.speaking} onChange={event => { const speechRate = Number(event.target.value); setSettings(current => ({ ...current, speechRate })); clearTimeout(rateTimer.current); rateTimer.current = setTimeout(() => { void control(() => api.saveSettings({ ...liveSettings.current, speechRate })) }, 300) }} /></label>
      <label className="companion-field" title={copy.readingHint}>{copy.readingMode}<select aria-label={copy.readingMode} value={settings.readingMode} disabled={locked || voice.speaking} onChange={event => { void control(() => api.saveSettings({ ...settings, readingMode: event.target.value as Settings['readingMode'] })) }}><option value="summary">{copy.summary}</option><option value="full">{copy.full}</option></select></label>
    </div>
  </>

  // Alt+1–3 switch views (also from a terminal); Ctrl+N, Ctrl+H and Esc act on the chat. See the shortcut list (Ctrl+/).
  const tabsDisabled = voice.transcribing || historyBusy || !conversation
  useShortcuts(visible, [
    { keys: 'Alt+1', inTerminal: true, run: () => { if (!tabsDisabled) showView('chat') } },
    { keys: 'Alt+2', inTerminal: true, run: () => { if (!tabsDisabled) showView('agent') } },
    { keys: 'Alt+3', inTerminal: true, run: () => { if (!tabsDisabled) showView('terminal') } },
    { keys: 'Mod+N', when: () => chatView, run: () => { if (!locked) void switchConversation(undefined, true) } },
    { keys: 'Mod+H', when: () => chatView, run: () => { if (!locked) void openHistory() } },
    // Not from another field: Esc there belongs to that field (it cancels the Daily Todo task editor).
    { keys: 'Escape', when: event => chatView && (busy || voice.speaking || voice.transcribing) && !popoverOpen() && !inOtherField(event.target, composer.current), run: () => stop() },
  ])
  // The model menu's groups, shared by the menu's "Recent" group and the model search beside it.
  const modelMenuDisabled = workView ? !snapshot || !work.ready : locked || !snapshot
  const modelGroups: ModelGroup[] = [
    { label: copy.proxyModels, options: models.filter(model => !isKiloFreeModel(model) && !configuredFree.includes(model)).map(model => ({ value: model, label: model })) },
    { label: copy.freeModels, options: [...configuredFree.map(model => ({ value: model, label: (modelNames[model] || model) + ' · Free' })), ...freeCatalogue.models.map(model => ({ value: model.id, label: model.name + ' · Free' }))] },
    { label: t('freeModels.kilo'), options: models.filter(isKiloFreeModel).map(model => ({ value: model, label: modelNames[model] || model })) },
  ]
  const recentModels = recentOptions(recentModelIds, modelGroups)
  // Folders open the folder dialog everywhere; files dropped on the chat become attachments.
  const drop = useFolderDrop(!!snapshot && !dropped && !settingsOpen && !groupsOpen && !openCodeOpen && !historyOpen && !browserId, paths => {
    setContinuous(false); voice.stop()
    setDropped({ paths, target: terminalOpen && !foldersOpen ? 'terminal' : 'workspace' })
    setFoldersOpen(false)
  }, showError, chatView && !foldersOpen ? files => { void attachFiles(files) } : undefined)

  return <div {...drop.handlers} ref={page} className={'companion-page' + (!chatView ? ' is-work' : '') + (focusMode.active ? ' is-focus-mode' : '')} data-companion-ready={!!snapshot && !!conversation && !historyBusy}>
    {noteOver && createPortal(<div className="daily-note-sheet" onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && !dailyTodo.operation && !dailyTodo.folderBusy) closeNote() }}
      /* A file dropped here is not meant for this page behind the shown one. */
      onDragEnter={event => event.stopPropagation()} onDragOver={event => { event.preventDefault(); event.stopPropagation() }} onDrop={event => { event.preventDefault(); event.stopPropagation() }}>{dailyNote}</div>, document.body)}
    {drop.dragging && <div className="folder-drop-overlay" role="status"><Folder size={30} /><span>{t(chatView && !foldersOpen ? 'companion.page.dropOverlayChat' : 'companion.page.dropOverlay')}</span></div>}
    <PageHeader icon={Sparkles} title={copy.title} description={copy.subtitle} actions={<><button type="button" role="switch" aria-checked={speechEnabled} aria-label={t('companion.page.readRepliesAloud')} title={t('companion.page.readRepliesAloud')} className="companion-speech-switch" disabled={savingControl || !snapshot} onClick={() => { void toggleSpeech() }}>{speechEnabled ? <Volume2 size={16} /> : <VolumeX size={16} />}{speechEnabled ? t('companion.page.readAloudOn') : t('companion.page.readAloudOff')}</button>
      {chatView && <Button variant="outline" size="sm" title={avatarVisible ? t('companion.page.hideAvatar') : t('companion.page.showAvatar')} disabled={locked || !snapshot} onClick={() => { void control(() => api.saveSettings({ ...settings, avatarVisible: !avatarVisible })) }}>{avatarVisible ? <EyeOff className="mr-2 h-3.5 w-3.5" /> : <Eye className="mr-2 h-3.5 w-3.5" />}{avatarVisible ? t('companion.page.hideAvatar') : t('companion.page.showAvatar')}</Button>}
      <Button variant="outline" size="sm" title={copy.settings} disabled={locked || !snapshot} onClick={() => { setContinuous(false); voice.stop(); setSettingsOpen(true) }}><Settings2 className="mr-2 h-3.5 w-3.5" />{copy.settings}</Button></>} />
    {snapshot?.avatarModelError && dismissedAvatarError !== snapshot.avatarModelError && <p role="alert" className="companion-error"><span>{errorText(snapshot.avatarModelError)}</span><button aria-label={copy.cancel} onClick={() => setDismissedAvatarError(snapshot.avatarModelError || '')}><X size={13} /></button></p>}
    {snapshot?.warnings?.map(warning => <p key={warning} role="status" className="companion-notice">{errorText(warning)}</p>)}
    {chatView && voice.notice && <p role="status" className="mb-3 rounded-lg border border-[var(--glass-border)] bg-[var(--glass-bg)] px-4 py-3 text-sm text-[var(--text-secondary)]">{voice.notice}<button className="ml-3" aria-label={copy.cancel} onClick={voice.clearNotice}><X size={13} /></button></p>}
    {chatView && !avatarVisible && <div className="companion-compact-controls">{voiceControls}</div>}
    <div className={'companion-layout' + (!chatView || (!avatarVisible && !noteBeside) ? ' is-avatar-hidden' : '') + (noteBeside ? ' has-daily-todo' : '')}>
      {chatView && (avatarVisible || noteBeside) && <aside className={noteBeside ? 'companion-daily-sidebar' : undefined}>
      {avatarVisible && <section className="companion-stage">
        <div className="companion-stage-header"><span className="companion-eyebrow" aria-hidden="true"><span className="companion-online" /></span><button className="companion-icon-button" title={copy.avatar + ' · ' + copy.avatarHint} aria-label={copy.avatar} disabled={locked || !snapshot} onClick={() => { void control(() => settings.avatarMode === '3d' ? api.pickAvatarModel() : api.pickAvatar()) }}><Sparkles size={16} /></button><button className="companion-icon-button" aria-label={t('companion.page.resetAvatar')} title={t('companion.page.resetAvatar')} disabled={locked || !snapshot} onClick={async () => { if (await confirm(t('companion.page.resetAvatarConfirm'))) void control(() => settings.avatarMode === '3d' ? api.resetAvatarModel() : api.resetAvatar()) }}><RefreshCw size={16} /></button></div>
        <Avatar state={state} image={snapshot?.avatarUrl || ''} name={settings.name} level={voice.level} avatarMode={settings.avatarMode} modelUrl={snapshot?.avatarModelUrl || ''} />
        <h2 className="companion-name flex max-w-full items-center justify-center gap-2"><span className="min-w-0 break-words">{settings.name}</span><button type="button" className="companion-icon-button shrink-0" aria-label={t('companion.page.editName')} title={copy.name} disabled={locked || !snapshot} onClick={() => { setContinuous(false); voice.stop(); setSettingsOpen(true) }}><Pencil size={14} /></button></h2>
        <div className={'companion-status ' + (state !== 'idle' ? 'companion-active' : '')}><div className="companion-voice-bars"><span /><span /><span /></div>{snapshot ? voice.preparing ? copy.preparingRecognition : copy[state] : copy.loading}</div>
        <details className="companion-stage-options" open={stageOptionsOpen} onToggle={event => saveStageOptions(event.currentTarget.open)}>
          <summary>{t('companion.page.avatarAndReading')}</summary>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2"><select aria-label={t('companion.page.avatarMode')} className="companion-select" value={settings.avatarMode} disabled={locked} onChange={event => { void control(() => api.saveSettings({ ...settings, avatarMode: event.target.value as Settings['avatarMode'] })) }}><option value="2d">2D</option><option value="3d">3D</option></select>
          <button className="companion-read-button text-xs" disabled={locked} onClick={() => { void control(() => api.pickAvatarModel()) }}><Upload size={13} />{t('companion.page.importModel')}</button>
          <button className="companion-read-button text-xs" disabled={locked} onClick={() => { void control(() => api.resetAvatarModel()) }}>{t('companion.page.builtInOctopus')}</button>
        </div>
        <div className="mt-5 w-full">{voiceControls}</div>
        </details>
      </section>}
      {noteBeside && dailyNote}
      </aside>}
      <section className="companion-chat">
        <div className="companion-chat-header"><div className="companion-tabs" role="tablist" aria-label={copy.title} onKeyDown={event => { if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return; const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]; const index = buttons.indexOf(document.activeElement as HTMLButtonElement); const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length; event.preventDefault(); buttons[next]?.focus(); buttons[next]?.click() }}>{(['chat', 'agent'] as const).map(item => <button role="tab" aria-selected={!terminalOpen && mode === item} key={item} disabled={voice.transcribing || historyBusy || !conversation} {...activityDescription(item === 'agent' ? workTabActivity : chatTabActivity)} title={copy[item] + ' (' + shortcutLabel(item === 'chat' ? 'Alt+1' : 'Alt+2') + ')'} onClick={() => showView(item)}>{item === 'chat' ? <Bot size={14} /> : <Briefcase size={14} />}<span className="companion-tab-label">{copy[item]}</span><ActivityMark state={item === 'agent' ? workTabActivity : chatTabActivity} announce={false} /></button>)}<button role="tab" aria-selected={terminalOpen} disabled={voice.transcribing || historyBusy || !conversation} {...activityDescription(terminalTabActivity)} title={t('companion.page.terminal') + ' (' + shortcutLabel('Alt+3') + ')'} onClick={() => showView('terminal')}><Terminal size={14} /><span className="companion-tab-label">{t('companion.page.terminal')}</span><ActivityMark state={terminalTabActivity} announce={false} /></button></div>
          <div className="companion-session-controls flex min-w-0 flex-wrap items-center gap-1">{!runTab && <><select className="companion-select companion-model-select" aria-label={copy.model} title={workView && work.active ? t('companion.page.sessionModel') : undefined} value={shownModel} disabled={modelMenuDisabled} onChange={event => { recordRecentModel(event.target.value); chooseModel(event.target.value) }}><option value="" disabled>{copy.model}</option>
            {shownModel && !models.includes(shownModel) && !freeCatalogue.models.some(item => item.id === shownModel) && <option value={shownModel}>{shownModel}</option>}
            {!!recentModels.length && <optgroup label={t('modelSearch.recent')}>{recentModels.map(option => <option key={'recent:' + option.value} value={option.value}>{option.label}</option>)}</optgroup>}
            <optgroup label={copy.proxyModels}>{models.filter(model => !isKiloFreeModel(model) && !configuredFree.includes(model)).map(model => <option key={model} value={model}>{model}</option>)}</optgroup>
            <optgroup label={copy.freeModels}>{configuredFree.map(model => <option key={model} value={model}>{modelNames[model] || model} · Free</option>)}{freeCatalogue.models.map(model => <option key={model.id} value={model.id}>{model.name} · Free</option>)}</optgroup>
            {!!models.some(isKiloFreeModel) && <optgroup label={t('freeModels.kilo')}>{models.filter(isKiloFreeModel).map(model => <option key={model} value={model}>{modelNames[model] || model}</option>)}</optgroup>}
          </select>
          <ModelSearch groups={modelGroups} value={shownModel} onChange={chooseModel} disabled={modelMenuDisabled} />
          <ModelCheckBadge state={modelCheck} onRecheck={modelCheck.recheck} className="shrink-0 whitespace-nowrap" /></>}
          {!runTab && <button className="companion-icon-button" aria-label="OpenCode" title={t('companion.page.openCodeTitle')} onClick={() => { setContinuous(false); voice.stop(); setOpenCodeOpen(true) }}><CodeXml size={15} /></button>}
            <button className="companion-icon-button" title={copy.refresh} aria-label={copy.refresh} disabled={locked || !snapshot} onClick={() => void refreshModels()}><RefreshCw size={14} className={connecting ? 'animate-spin' : ''} /></button>
            {chatView && <><button className="companion-icon-button" title={copy.history + ' (' + shortcutLabel('Mod+H') + ')'} aria-label={copy.history} aria-keyshortcuts="Control+H" disabled={locked} onClick={() => { void openHistory() }}><History size={16} /></button>
            <button className="companion-icon-button" title={copy.newChat + ' (' + shortcutLabel('Mod+N') + ')'} aria-label={copy.newChat} aria-keyshortcuts="Control+N" disabled={locked} onClick={() => { void switchConversation(undefined, true) }}><Plus size={17} /></button></>}
            {/* In Chat the workspace chip of the context row manages folders; the header keeps no second entry. */}
            {!chatView && <Button variant="outline" size="sm" className="companion-folder-button" aria-label={copy.folderAccess} title={activeInfo ? activeInfo.paths.join('\n') : copy.folderAccessHint} disabled={!snapshot} onClick={openFolders}><FolderCog size={15} className="mr-1.5 shrink-0" /><span className="truncate">{workView ? folderSummary : String((snapshot?.workspaces.length || 0) + (snapshot?.remoteWorkspaces?.length || 0))}</span></Button>}
          </div>
          {/* Tips, terminal options and view toggles live in this row as icon buttons; they never add rows of their own. */}
          <div className="companion-header-tools">
            {/* In Chat the board is a chip of the context row (the header row has no room left); here an icon. */}
            {!chatView && board.available && snapshot && <AgentBoardPanel board={board} workspaces={snapshot.workspaces} onOpen={openAgent} />}
            {!runTab && <CompanionHints key={terminalOpen ? 'terminal' : workView ? 'work' : 'chat'} catalogue={terminalOpen ? undefined : freeCatalogue} loading={freeModelsLoading} folderDrop={!chatView}
              notices={kiloModelsError ? [kiloModelsError] : undefined}
              onRefresh={() => { void loadFreeModels(true).catch(() => { /* loadFreeModels already exposes the failure in the catalogue status. */ }) }}
              freeModelHint={(workView || chatView) && shownModel.startsWith('opencode-free/') && ((chatView && !workspaceEnabled) || freeModelScope?.access === 'read')
                ? chatView && !workspaceEnabled
                  ? t('companion.page.freeChatHint')
                  : copy.freeReadOnly
                : undefined} />}
            {chatView && <button type="button" className="companion-icon-button" aria-pressed={noteBeside || noteOver} aria-label={noteBeside || noteOver ? t('dailyTodo.hide') : t('dailyTodo.show')} title={noteBeside || noteOver ? t('dailyTodo.hide') : t('dailyTodo.show')} disabled={!snapshot} onClick={toggleNote}><ListTodo size={16} aria-hidden="true" /></button>}
            {terminalOpen && <div ref={setTerminalToolsSlot} className="companion-terminal-tools" />}
            {(workView || terminalOpen) && <button ref={focusMode.button} type="button" className="companion-icon-button companion-focus-toggle" aria-pressed={focusMode.active}
              aria-label={focusMode.active ? t('companion.page.focus.exitLabel') : t('companion.page.focus.enterLabel')}
              aria-keyshortcuts={FOCUS_MODE_SHORTCUT}
              title={focusMode.active ? t('companion.page.focus.exitTitle', { shortcut: FOCUS_MODE_SHORTCUT }) : t('companion.page.focus.enterTitle', { shortcut: FOCUS_MODE_SHORTCUT })}
              // Never disabled: focus returns to this button on exit, and toggle() already ignores re-entry.
              aria-busy={focusMode.pending} onClick={() => void focusMode.toggle()}>
              {focusMode.active ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
            </button>}
          </div>
        </div>
        {!runTab && isKiloFreeModel(shownModel) && <p className="companion-notice">{t('freeModels.kiloPrivacy')}</p>}
        {focusMode.failed && !chatView && <p className="companion-error" role="alert">{t('companion.page.focusFailed')}</p>}
        {historyError && <div className="companion-error" role="alert"><AlertCircle size={15} className="mt-0.5 shrink-0" /><span className="flex-1">{copy.historyLoadFailed} <ErrorText error={historyError} /></span><Button size="sm" variant="outline" disabled={historyBusy || busy} onClick={() => { void initialize() }}>{historyBusy ? <LoaderCircle size={13} className="mr-1 animate-spin" /> : null}{copy.retry}</Button></div>}
        {workView && notice && <p className="companion-notice" role="status">{notice}</p>}
        {(workView || terminalOpen) && !browserId && !historyOpen && error && <div className="companion-error" role="alert"><AlertCircle size={15} className="mt-0.5 shrink-0" /><span className="flex-1"><ErrorText error={error} /></span><button aria-label={copy.cancel} onClick={() => setError('')}><X size={13} /></button></div>}
        {/* A chat reply running in the background that needs the user is answered here, without going back to the chat. */}
        {!chatView && chatActivity === 'waiting' && <section className="companion-background-approvals" aria-label={t('companion.page.background.waiting')}>
          <p className="companion-background-approvals-title"><ActivityMark state="waiting" announce={false} />{t('companion.page.background.waiting')}</p>
          {approvalCards}
        </section>}
        {snapshot && <WorkSessions onActivity={setWorkActivity} agentStates={boardStates.work} runs={commandRuns} runModels={workModels} runFocus={runFocus} commanderFocus={commanderFocus} reveal={revealWork} work={work} snapshot={snapshot} copy={copy} models={workModels} visible={visible && workView} screenReaderMode={!!snapshot.accessibilitySupportEnabled} prepare={prepareWorkTerminal}
          loadHistory={async id => (await companionHistory.get(id))?.messages.filter(message => (message.role === 'user' || message.role === 'assistant') && message.content.trim()).map(({ role, content }) => ({ role: role as 'user' | 'assistant', content }))}
          onFolders={openFolders} onAddFolder={() => { void control(() => api.addWorkspace()) }} onError={showError} />}
        {(window.electronAPI?.terminal || terminalOpen) && terminalMounted && <div className="companion-terminal-panel" hidden={!terminalOpen}><Suspense fallback={null}><TerminalPanel optionsSlot={terminalToolsSlot} onActivity={setTerminalActivity} createdTerminalId={createdTerminalId} reveal={revealTerminal} agentStates={boardStates.terminal} visible={visible && terminalOpen} workspaces={snapshot?.workspaces || []} model={selectedModel} onOpenWork={() => { showView('agent'); if (snapshot?.workspaces[0]) openWorkSession({ workspaceId: snapshot.workspaces[0].id, groupId: '', accessScope: 'group', relativePath: '' }); else openFolders() }} screenReaderMode={!!snapshot?.accessibilitySupportEnabled} /></Suspense></div>}
        {chatView && <>{/* One context line: workspace and engine chips on the left, the shared terminals and terminal
            access on the right. Nothing in it opens inline; details live in tooltips, popovers and dialogs. */}
          <div className="companion-chat-context">
            <ChatWorkspaceAccess selection={chatWorkspace} onChange={chooseChatWorkspace} onManage={openFolders} disabled={locked || voice.speaking} snapshot={snapshot || undefined} onSnapshot={applySnapshot} />
            <label className="companion-chip-select" title={copy.agentEngine}><Cpu size={14} aria-hidden="true" />
              <select aria-label={copy.agentEngine} value={chatEngine} disabled={locked || voice.speaking} onChange={event => chooseChatEngine(event.target.value as ChatEngine)}>
                <option value="chat">{engineLabel('chat')}</option><option value="opencode">OpenCode v2</option><option value="claude" disabled={!snapshot?.claudeCode?.available && chatEngine !== 'claude'}>Claude Code{snapshot?.claudeCode?.available ? '' : t('companion.work.notInstalled')}</option>
              </select></label>
            {/* The shared terminals stay next to their access button and scroll sideways rather than taking another line. */}
            <div className="companion-terminal-group">{board.available && snapshot && board.cards.length > 0 && <AgentBoardPanel chip board={board} workspaces={snapshot.workspaces} onOpen={openAgent} />}
            {terminalAccess.enabled && <TerminalStatusStrip terminals={brain.shared} watch={terminalAccess.watch} onWatch={toggleWatch} onMention={terminal => setInput(current => (current && !current.endsWith(' ') ? current + ' ' : current) + '@' + terminal.ref + ' ')} />}
            <ChatTerminalAccess access={terminalAccess} terminals={brain.terminals} disabled={locked || voice.speaking || !brain.available} onChange={chooseTerminalAccess} /></div>
          </div><div ref={attachMessageList} className="companion-messages" aria-busy={busy} onScroll={event => followMessageList(event.currentTarget)}>
          <div className="companion-message-stack">{messages.map((message, index) => {
            const last = index === messages.length - 1
            const placeholder = message.content || message.error ? undefined
              : message.tools?.length && (!busy || !last) ? t('companion.page.noText')
              : busy && last ? waitingText : copy.waiting
            const retrySource = message.retryOf ? messages.find(item => item.id === message.retryOf)?.model || t('companion.page.previousReply') : undefined
            const footer = !busy && toolRecovery?.answerId === message.id && last ? <div data-tool-recovery className="mt-3 space-y-2 rounded-lg border border-[var(--glass-border)] p-3 text-sm">
              <p>{t('companion.page.templateRefusal')}</p>
              {!recoveryOpen ? <Button size="sm" variant="outline" disabled={locked} onClick={() => { setContinuous(false); voice.stop(); setRecoveryOpen(true) }}>{t('companion.page.changeToolModel')}</Button> : <>
                <p className="text-xs text-[var(--text-muted)]">{t('companion.page.retryHint')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <select className="companion-select max-w-full" aria-label={t('companion.page.retryToolModel')} value={recoveryModel} disabled={locked} onChange={event => setRecoveryModel(event.target.value)}>
                    <option value="" disabled>{t('companion.page.chooseDifferentModel')}</option>
                    <optgroup label={copy.proxyModels}>{models.filter(model => model !== toolRecovery.sourceModel).map(model => <option key={model} value={model}>{model}</option>)}</optgroup>
                    <optgroup label={copy.freeModels}>{freeCatalogue.models.filter(model => model.id !== toolRecovery.sourceModel).map(model => <option key={model.id} value={model.id}>{model.name} · Free</option>)}</optgroup>
                  </select>
                  <Button size="sm" aria-label={t('companion.page.retryWithSelected')} disabled={locked || !recoveryModel || recoveryModel === toolRecovery.sourceModel} onClick={() => { void send(undefined, { candidate: toolRecovery, model: recoveryModel }) }}>{t('companion.page.retryWithSelected')}</Button>
                  <Button size="sm" variant="ghost" onClick={() => { setRecoveryOpen(false); setRecoveryModel('') }}>{copy.cancel}</Button>
                </div>
                {recoveryModel.startsWith('opencode-free/') && freeModelScope?.access === 'read' && <p data-retry-free-limit className="text-xs text-warning">{t('companion.page.freeRetryReadOnly')}</p>}
              </>}
            </div> : undefined
            return <CompanionMessageItem key={message.id} message={message} name={settings.name} copy={copy} locale={i18n.language} retrySource={retrySource} placeholder={placeholder}
              speakDisabled={busy || voice.recording || !speechEnabled} onSpeak={speakMessage} onReply={workspaceAgent.reply} footer={footer}
              canRegenerate={last && message.role === 'assistant' && !busy && messages.some(item => item.role === 'user')} canEdit={message.role === 'user' && !busy}
              actionsDisabled={locked} onRegenerate={onRegenerate} onEdit={onEdit} />
          })}</div>
          {messages.length === 0 && <div className="companion-empty"><Sparkles className="mb-2 text-[var(--companion-accent)]" size={24} /><h2>{copy.greeting}</h2><div className="mt-3 grid w-full gap-2">{[copy.suggestion1, copy.suggestion2, copy.suggestion3].map(text => <button key={text} className="companion-suggestion" onClick={() => { setInput(text); focusComposer() }}>{text}<ArrowUpRight className="ml-auto shrink-0" size={14} /></button>)}</div>
            {models.length === 0 && <div className="mt-3 flex flex-wrap items-center justify-center gap-3"><Button variant="outline" size="sm" disabled={connecting || !snapshot} onClick={() => void refreshModels()}>{connecting ? <LoaderCircle size={14} className="mr-2 animate-spin" /> : null}{copy.connect}</Button><JumpLink to="/connections/providers" className="text-sm">{t('chat.addModels')}</JumpLink></div>}
          </div>}
          {/* Sticks to the bottom edge of the list while the reader is away from the newest message. */}
          {awayFromLatest && messages.length > 0 && <div className="companion-jump-latest"><button type="button" onClick={jumpToLatest}><ArrowDown size={14} aria-hidden="true" />{t('companion.message.jumpToLatest')}</button></div>}
        </div>
        {notice && <div className="companion-notice" role="status"><span>{notice}</span><button aria-label={copy.cancel} onClick={() => setNotice('')}><X size={13} /></button></div>}
        {!browserId && !historyOpen && error && <div className="companion-error" role="alert"><AlertCircle size={15} className="mt-0.5 shrink-0" /><span className="flex-1"><ErrorText error={error} /></span><button aria-label={copy.cancel} onClick={() => setError('')}><X size={13} /></button></div>}
        <div className="companion-composer">
          {approvalCards}
          {terminalAccess.enabled && /(?:^|\s)@$/.test(input) && !!brain.shared.length && <div className="terminal-brain-strip mb-2" role="listbox" aria-label={t('terminalBrain.terminals')}>
            {brain.shared.map(terminal => <button key={terminal.id} type="button" role="option" aria-selected="false" className="terminal-brain-chip px-2 py-0.5" onClick={() => setInput(current => current.replace(/@$/, '@' + terminal.ref + ' '))}>
              <span className="font-mono">{terminal.ref}</span>&nbsp;<span className="truncate">{terminal.name}</span></button>)}
          </div>}
          {!!attachments.length && <div className="companion-attachments">{attachments.map((file, index) => <span key={file.name + ':' + index} className="companion-attachment" title={file.name + ' · ' + formatBytes(file.size)}><FileText size={12} aria-hidden="true" /><span className="truncate">{file.name}</span><button type="button" aria-label={t('companion.page.removeAttachmentNamed', { name: file.name })} onClick={() => setAttachments(current => current.filter((_, position) => position !== index))}><X size={12} /></button></span>)}</div>}
          <textarea ref={composer} aria-label={copy.placeholder} placeholder={copy.placeholder} rows={2} value={voice.partial ? joinSpeech(input, voice.partial) : input} readOnly={!!voice.partial} data-live-partial={voice.partial ? 'true' : undefined} disabled={historyBusy} onChange={event => setInput(event.target.value)} onPaste={event => { const pasted = Array.from(event.clipboardData.files); /* Text copied with a picture of itself (spreadsheet cells, slides) pastes as text. */ if (!pasted.length || event.clipboardData.getData('text/plain')) return; event.preventDefault(); void attachFiles(pasted) }} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); void send() } }} />
          <div className="companion-composer-footer"><span className="companion-composer-note" /><div className="flex gap-2">
            <input ref={filePicker} type="file" multiple hidden tabIndex={-1} aria-hidden="true" onChange={event => { const picked = Array.from(event.currentTarget.files || []); event.currentTarget.value = ''; if (picked.length) void attachFiles(picked) }} />
            <button className="companion-icon-button" aria-label={t('companion.page.attachFile')} title={t('companion.page.attachFileTitle')} disabled={!snapshot || historyBusy || attachments.length >= MAX_ATTACHMENTS} onClick={() => filePicker.current?.click()}><Paperclip size={17} /></button>
            <button className={'companion-icon-button ' + (voice.recording ? '!text-danger' : '')} aria-label={voice.recording ? copy.finishRecord : copy.record} title={voice.recording ? copy.finishRecord : copy.recordHint} disabled={busy || voice.transcribing || !snapshot} onClick={() => { setError(''); setContinuousPaused(false); if (voice.recording) voice.finishRecording(); else void voice.startRecording() }}>{voice.transcribing ? <LoaderCircle size={17} className="animate-spin" /> : <Mic size={17} />}</button>
            {busy || voice.speaking || voice.transcribing ? <Button size="sm" variant="outline" onClick={() => stop()}><Square size={13} className="mr-1" />{copy.stop}</Button> : <Button size="sm" disabled={(!input.trim() && !attachments.length) || voice.recording || !snapshot} onClick={() => { void send(); focusComposer() }}><Send size={13} className="mr-1" />{copy.send}</Button>}
          </div></div>
        </div>
        </>}
      </section>
    </div>
    <SshPromptDialog />
    {dropped && snapshot && <FolderDropDialog paths={dropped.paths} target={dropped.target} snapshot={snapshot} onClose={() => setDropped(null)} onImported={next => { applySnapshot(next); setFoldersOpen(true) }} onTerminal={id => { setCreatedTerminalId(id); showView('terminal') }} />}
    <Dialog open={foldersOpen} onOpenChange={setFoldersOpen}><DialogContent className="companion-settings max-h-[88vh] max-w-3xl overflow-y-auto">
      <DialogHeader><DialogTitle className="flex items-center gap-2"><FolderCog size={18} />{copy.folderAccess}</DialogTitle><DialogDescription>{copy.folderAccessHint}</DialogDescription></DialogHeader>
      <AuthorizedFolders onError={showError} embedded workspaces={snapshot?.workspaces || []} remote={snapshot?.remoteWorkspaces} groups={snapshot?.groups || []} sessionCounts={sessionCounts} disabled={savingControl || !snapshot} onAdd={() => { void control(() => api.addWorkspace()) }} onAddRemote={window.electronAPI?.ssh && (() => { setFoldersOpen(false); setRemoteFolderOpen(true) })} onRemoteTerminal={workspace => void openRemoteTerminal(workspace)} onGroups={() => { setFoldersOpen(false); setContinuous(false); voice.stop(); setGroupsOpen(true) }} onBrowse={id => { setFoldersOpen(false); void openFolder(id, '') }} onAccess={async (id, writable) => { if (!await confirm(t('companion.page.changeAccessConfirm'))) return; void control(() => api.updateWorkspace(id, writable)) }} onRemove={async id => { if (!await confirm(t('companion.page.removeAccessConfirm'))) return; void control(() => api.updateWorkspace(id, null)) }} onWork={openWorkSession} />
    </DialogContent></Dialog>
    {remoteFolderOpen && <RemoteFolderDialog onClose={() => { setRemoteFolderOpen(false); setFoldersOpen(true) }} onAdd={async input => applySnapshot(await api.addRemoteWorkspace(input))} />}
    {settingsOpen && snapshot && <CompanionSettings settings={settings} home={snapshot.home} copy={copy} onClose={() => setSettingsOpen(false)} onSave={saveSettings} />}
    {groupsOpen && snapshot && <WorkspaceGroupsPanel groups={snapshot.groups || []} workspaces={snapshot.workspaces} remote={snapshot.remoteWorkspaces} onClose={() => setGroupsOpen(false)} onSave={group => updateGroup(() => api.saveWorkspaceGroup(group))} onDelete={id => updateGroup(() => api.deleteWorkspaceGroup(id))} />}
    {openCodeOpen && <OpenCodePanel
 disabled={busy || historyBusy} onClose={() => setOpenCodeOpen(false)} onUpdated={async () => { const next = await api.get({ assets: false }); applySnapshot(next); await loadFreeModels() }} />}
    <ChatHistoryDialog open={historyOpen} onOpenChange={setHistoryOpen} contextLabel={t('companion.page.historyContext')} items={historyItems.filter(item => item.promptId === 'chat')} activeId={conversation?.conversationId || ''} busy={historyBusy} loading={false} error={historyOpen ? error : ''} onLoad={id => { void switchConversation(id) }} onRefresh={() => { void companionHistory.list().then(setHistoryItems).catch(error => showError(String(error))) }} onDelete={async id => {
      if (id === conversation?.conversationId) { await switchConversation(undefined, true, id); return }
      setHistoryBusy(true)
      await companionHistory.remove(id).then(() => companionHistory.list()).then(setHistoryItems).catch(error => showError(String(error))).finally(() => setHistoryBusy(false))
    }} />
    <Dialog open={!!browserId} onOpenChange={open => { if (!open) setBrowserId('') }}><DialogContent className="max-h-[80vh] max-w-xl overflow-y-auto"><DialogHeader><DialogTitle>{copy.browse}</DialogTitle><DialogDescription>{copy.fileNote}</DialogDescription></DialogHeader><div className="flex flex-wrap items-center gap-2 text-sm"><Button size="sm" variant="outline" disabled={fileBusy || !folderPath} onClick={() => void openFolder(browserId, folderPath.split(/[\\/]/).slice(0, -1).join('/'))}><ChevronLeft size={16} />{copy.parent}</Button><span className="min-w-0 flex-1 break-all">{[...(snapshot?.workspaces || []), ...(snapshot?.remoteWorkspaces || [])].find(folder => folder.id === browserId)?.name} / {folderPath}</span></div>{error && <div role="alert" className="text-sm text-danger"><ErrorText error={error} /></div>}<div className="grid gap-1">{fileBusy ? <LoaderCircle className="m-4 animate-spin" /> : files.length ? files.map(file => <button className="flex items-center gap-2 rounded-lg p-2 text-left text-sm hover:bg-[var(--glass-bg)]" key={file.relativePath} onClick={async () => {
      if (file.directory) { await openFolder(browserId, file.relativePath); return }
      setFileBusy(true)
      try {
        const content = await api.readFile(browserId, file.relativePath)
        addAttachments([{ name: file.name, content, size: new TextEncoder().encode(content).length }]); setBrowserId(''); showView('chat')
      } catch (error) { showError(String(error)); setBrowserId('') } finally { setFileBusy(false) }
    }}>{file.directory ? <Folder size={14} /> : <FileText size={14} />}<span className="flex-1 break-all">{file.name}</span>{!file.directory && <span className="text-[var(--text-muted)]">{copy.attach}</span>}</button>) : <p className="p-3 text-xs">{copy.noFiles}</p>}</div></DialogContent></Dialog>
  </div>
}
