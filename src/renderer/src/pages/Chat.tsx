import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertCircle,
  Bot,
  Copy,
  FileText,
  History,
  Image as ImageIcon,
  Languages,
  LoaderCircle,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { PageHeader } from '@/components/layout/PageHeader'
import { JumpLink } from '@/components/ui/jump-link'
import { inOtherField, popoverOpen, shortcutLabel, useShortcuts } from '@/lib/shortcuts'
import { ModelSearch, recordRecentModel, type ModelGroup } from '@/components/ui/model-search'
import { useChatActivity } from '@/stores/chatActivityStore'
import { ModelCheckBadge } from '@/components/ui/model-check-badge'
import { clearPreverifyCache, useModelPreverification } from '@/lib/modelPreverify'
import { LoadError } from '@/components/ui/load-error'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirmation-provider'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectLabel, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { AppConfig, SystemPrompt } from '@/types/electron'
import { internalInferenceFetch } from '@/lib/internalInferenceClient'
import { createTextThrottle, streamTextInterval } from '@/lib/streamText'
import { cn } from '@/lib/utils'
import { CHAT_BUILTIN_PROMPTS } from '@/lib/chatPrompts'
import { TRANSLATION_TARGETS, lastTranslationTarget, rememberTranslationTarget, withTranslationTarget, type TranslationTarget } from '@/lib/translation'
import { toChatApiMessages } from '@/lib/chatRequest'
import { ModelFeatureControls } from '@/components/proxy/ModelFeatureControls'
import { ErrorText } from '@/components/ui/error-text'
import { ChatWorkspaceAccess, WorkspaceAgentStatus } from '@/components/chat/ChatWorkspaceAccess'
import { useWorkspaceAgent } from '@/hooks/useWorkspaceAgent'
import { chatWorkspaceIdentity, workspaceSelectionFromState, workspaceStateFields, type ChatWorkspaceSelection } from '@/lib/workspaceAgent'
import type { CompanionSnapshot } from '@shared/companion'
import { isKiloFreeModel } from '@shared/freeModels'
import { MessageMarkdown } from '@/components/chat/MessageMarkdown'
import { toast } from '@/hooks/use-toast'
import { ChatHistoryDialog } from '@/components/chat/ChatHistoryDialog'
import { type ChatAttachment, type ChatMessage, type PersistedChatState, loadPersistedChatState, persistChatState } from '@/lib/chatWorkspace'
import { chatHistoryStorage, createConversation, updateHistorySummaries, type ChatConversation, type ChatHistorySummary } from '@/lib/chatHistory'
import {
  type ChatApiMessage,
  readChatCompletionStream,
} from '@/lib/chatClient'

interface ModelListResponse {
  data?: Array<{ id: string; name?: string; owned_by?: string }>
  kilo?: { stale: boolean; error?: string }
}

const TASKS_COLLAPSED_KEY = 'dailyworkmate.chat.tasksCollapsed'
const readTasksCollapsed = () => { try { return localStorage.getItem(TASKS_COLLAPSED_KEY) === 'true' } catch { return false } }
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_TEXT_BYTES = 2 * 1024 * 1024
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const FILE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,.txt,.md,.markdown,.csv,.json,.yaml,.yml,.xml,.html,.css,.js,.jsx,.ts,.tsx,.py,.java,.c,.cpp,.h,.hpp,.go,.rs,.sh,.ps1,.sql,.toml,.ini,.log'
const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'json', 'yaml', 'yml', 'xml', 'html', 'css', 'js', 'jsx',
  'ts', 'tsx', 'py', 'java', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'sh', 'ps1', 'sql', 'toml', 'ini', 'log',
])

function createId(): string {
  return crypto.randomUUID()
}

function isTextFile(file: File): boolean {
  const extension = file.name.split('.').pop()?.toLowerCase() || ''
  return file.type.startsWith('text/')
    || ['application/json', 'application/xml', 'application/javascript'].includes(file.type)
    || TEXT_EXTENSIONS.has(extension)
}

function readFile(file: File, mode: 'text' | 'dataUrl'): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error(`Unable to read ${file.name}`))
    if (mode === 'dataUrl') reader.readAsDataURL(file)
    else reader.readAsText(file)
  })
}

async function createAttachment(file: File): Promise<ChatAttachment> {
  if (file.type.startsWith('image/')) {
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) throw new Error(`UNSUPPORTED_FILE:${file.name}`)
    if (file.size > MAX_IMAGE_BYTES) throw new Error(`IMAGE_TOO_LARGE:${file.name}`)
    return {
      id: createId(), name: file.name, mimeType: file.type, size: file.size,
      kind: 'image', content: await readFile(file, 'dataUrl'),
    }
  }
  if (!isTextFile(file)) throw new Error(`UNSUPPORTED_FILE:${file.name}`)
  if (file.size > MAX_TEXT_BYTES) throw new Error(`TEXT_TOO_LARGE:${file.name}`)
  return {
    id: createId(), name: file.name, mimeType: file.type || 'text/plain', size: file.size,
    kind: 'text', content: await readFile(file, 'text'),
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}


/** Stays mounted while other pages are shown (see MainLayout), so a reply keeps running in the background. */
export function Chat({ visible = true }: { visible?: boolean }) {
  const { t } = useTranslation()
  const confirm = useConfirm(visible)
  const [restoredState] = useState(() => loadPersistedChatState())
  const [workspaceSnapshot, setWorkspaceSnapshot] = useState<CompanionSnapshot | null>(null)
  const [agentState, setAgentState] = useState(() => ({ selection: workspaceSelectionFromState(restoredState), sessionId: restoredState.agentSessionId || '', access: restoredState.agentWorkspaceAccess || '' }))
  const workspaceAgent = useWorkspaceAgent()
  const [messages, setMessages] = useState<ChatMessage[]>(restoredState.messages)
  const [attachments, setAttachments] = useState<ChatAttachment[]>(restoredState.draftAttachments || [])
  const [input, setInput] = useState(restoredState.draft || '')
  const [models, setModels] = useState<Array<{ id: string; owner: string; name?: string }>>([])
  const [model, setModel] = useState(restoredState.model)
  const [prompts, setPrompts] = useState<SystemPrompt[]>(CHAT_BUILTIN_PROMPTS)
  const [promptId, setPromptId] = useState(restoredState.promptId)
  const [features, setFeatures] = useState({ vision: restoredState.vision, thinking: restoredState.thinking })
  const [savedSystemPrompt, setSavedSystemPrompt] = useState(restoredState.systemPrompt)
  const [translationTarget, setTranslationTarget] = useState<TranslationTarget>(restoredState.translationTarget ?? lastTranslationTarget())
  const [tasksCollapsed, setTasksCollapsed] = useState(readTasksCollapsed)
  const toggleTasks = (collapsed: boolean) => { setTasksCollapsed(collapsed); try { localStorage.setItem(TASKS_COLLAPSED_KEY, String(collapsed)) } catch { /* per-device convenience only */ } }
  const [conversation, setConversation] = useState(() => ({ id: restoredState.conversationId || createId(), createdAt: restoredState.createdAt || Date.now() }))
  const [historyReady, setHistoryReady] = useState(false)
  const [historyBusy, setHistoryBusy] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [historyItems, setHistoryItems] = useState<ChatHistorySummary[]>([])
  const [storageWarning, setStorageWarning] = useState(false)
  const [isReadingFiles, setIsReadingFiles] = useState(false)
  const [editingPrompt, setEditingPrompt] = useState<SystemPrompt | null>(null)
  const [isSavingPrompt, setIsSavingPrompt] = useState(false)
  const [promptEditorError, setPromptEditorError] = useState('')
  const [config, setConfig] = useState<AppConfig | null>(null)
  const [isLoadingModels, setIsLoadingModels] = useState(true)
  const [isSending, setIsSending] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [error, setError] = useState('')
  const [modelNotice, setModelNotice] = useState('')
  // Kept apart from the composer error so a failed model load shows one message, not two.
  const [modelsError, setModelsError] = useState('')
  const [openCodeModelsError, setOpenCodeModelsError] = useState('')
  const [kiloModelsError, setKiloModelsError] = useState('')
  const [verifyingModel, setVerifyingModel] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const followOutputRef = useRef(true)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const workspaceVersionRef = useRef(0)
  const fileReadRef = useRef(false)
  const persistTimerRef = useRef<number | undefined>(undefined)
  const historyBusyRef = useRef(false)
  const historyReadyRef = useRef(false)
  const mountedRef = useRef(true)
  const initializeVersionRef = useRef(0)
  const snapshotRef = useRef<PersistedChatState>(restoredState)
  const conversationModelRef = useRef(restoredState.model)
  const openCodeModel = model.startsWith('opencode-free/')
  const nativeChat = openCodeModel || !!agentState.selection.workspaceId
  const visionEnabled = !nativeChat && (features.vision === 'enabled' || (features.vision === 'auto' && config?.modelFeatureDefaults?.vision !== 'disabled'))

  const selectedPrompt = useMemo(
    () => prompts.find(prompt => prompt.id === promptId),
    [promptId, prompts],
  )
  const effectiveSystemPrompt = savedSystemPrompt ?? selectedPrompt?.prompt ?? ''
  const isTranslation = selectedPrompt?.type === 'translation'
  // Translation tasks send the chosen target language with the task prompt.
  const requestSystemPrompt = isTranslation ? withTranslationTarget(effectiveSystemPrompt, translationTarget) : effectiveSystemPrompt
  const modelAvailable = models.some(item => item.id === model)
  const canVerifyModel = modelAvailable || Boolean(!openCodeModel && model && conversationModelRef.current === model)
  // Checked in the background as soon as a listed model is selected, so sending does not wait for it.
  const preverify = useModelPreverification(model, modelAvailable && !isLoadingModels)
  const modelPrechecked = preverify.model === model && preverify.status === 'ready'
  snapshotRef.current = {
    messages, model, promptId, ...features,
    conversationId: conversation.id, createdAt: conversation.createdAt,
    draft: input, draftAttachments: attachments, systemPrompt: effectiveSystemPrompt, translationTarget,
    ...workspaceStateFields(agentState.selection), agentSessionId: agentState.sessionId, agentWorkspaceAccess: agentState.access,
  }

  const applyConversation = (entry: ChatConversation) => {
    snapshotRef.current = entry
    conversationModelRef.current = entry.model
    setConversation({ id: entry.conversationId, createdAt: entry.createdAt })
    setMessages(entry.messages)
    setInput(entry.draft || '')
    setAttachments(entry.draftAttachments || [])
    setModel(current => entry.model || current)
    setPromptId(entry.promptId)
    setSavedSystemPrompt(entry.promptId ? prompts.find(prompt => prompt.id === entry.promptId)?.prompt ?? entry.systemPrompt : entry.systemPrompt)
    setFeatures({ vision: entry.vision, thinking: entry.thinking })
    setTranslationTarget(entry.translationTarget ?? lastTranslationTarget())
    setAgentState({ selection: workspaceSelectionFromState(entry), sessionId: entry.agentSessionId || '', access: entry.agentWorkspaceAccess || '' })
    workspaceAgent.reset()
    setError('')
    setModelNotice('')
    setIsDragging(false)
    if (fileInputRef.current) fileInputRef.current.value = ''
    persistChatState(entry)
  }

  const initializeHistory = async () => {
    const version = ++initializeVersionRef.current
    setHistoryLoading(true)
    setHistoryError('')
    try {
      const entry = await chatHistoryStorage.initialize(restoredState)
      const items = await chatHistoryStorage.list()
      if (!mountedRef.current || initializeVersionRef.current !== version) return
      applyConversation(entry)
      setHistoryItems(items)
      historyReadyRef.current = true
      setHistoryReady(true)
    } catch (loadError) {
      console.warn('[Chat] History initialization failed:', loadError)
      if (mountedRef.current && initializeVersionRef.current === version) {
        // The local backup has no image data. Saving it under its own id means it can never
        // overwrite the complete copy that history may still hold.
        if (restoredState.omittedImageIds?.length && snapshotRef.current.conversationId === restoredState.conversationId) {
          applyConversation(createConversation({ ...restoredState, conversationId: undefined, createdAt: undefined, omittedImageIds: undefined }))
        }
        setHistoryError(t('chat.history.loadFailed')); setStorageWarning(true)
        historyReadyRef.current = true; setHistoryReady(true)
      }
    } finally {
      if (mountedRef.current && initializeVersionRef.current === version) setHistoryLoading(false)
    }
  }

  const saveHistory = async (state: PersistedChatState) => {
    const entry = createConversation(state)
    persistChatState(entry)
    try {
      await chatHistoryStorage.save(entry)
      if (mountedRef.current) {
        setHistoryItems(current => updateHistorySummaries(current, entry))
        setStorageWarning(false)
      }
    } catch (saveError) {
      console.warn('[Chat] History save failed:', saveError)
      if (mountedRef.current) setStorageWarning(true)
    }
  }

  const loadWorkspace = useCallback(async (forceRefresh = false) => {
    setIsLoadingModels(true)
    setError('')
    setModelsError('')
    setOpenCodeModelsError('')
    setKiloModelsError('')
    try {
      const [nextConfig, storedPrompts] = await Promise.all([
        window.electronAPI.config.get(),
        window.electronAPI.prompts.getAll(),
      ])
      setConfig(nextConfig)

      const nextPrompts = storedPrompts.length > 0 ? storedPrompts : CHAT_BUILTIN_PROMPTS
      setPrompts(nextPrompts)

      // A catalogue outage must not hide the other source's usable models.
      const [proxy, openCode] = await Promise.allSettled([
        (async () => {
          const response = await internalInferenceFetch('/v1/models', { headers: forceRefresh ? { 'X-Refresh-Free-Models': 'true' } : {} })
          if (!response.ok) throw new Error(`${t('chat.errors.loadModels')} (HTTP ${response.status})`)
          return await response.json() as ModelListResponse
        })(),
        window.electronAPI.companion.openCodeModels(forceRefresh),
      ])
      if (proxy.status === 'rejected') setModelsError(proxy.reason instanceof Error ? proxy.reason.message : t('chat.errors.loadModels'))
      else if (proxy.value.kilo?.stale) setKiloModelsError(proxy.value.kilo.error || t('freeModels.kiloUnavailable'))
      if (openCode.status === 'rejected') setOpenCodeModelsError(t('chat.openCode.catalogueError'))
      else if (openCode.value.stale || openCode.value.error) setOpenCodeModelsError(openCode.value.error || t('chat.openCode.catalogueError'))
      const nextModels = [
        ...(proxy.status === 'fulfilled' ? (proxy.value.data || []).filter(item => !item.id.startsWith('opencode-free/')).map(item => ({ id: item.id, name: item.name, owner: item.owned_by || '' })) : []),
        ...(openCode.status === 'fulfilled' && !openCode.value.stale && !openCode.value.error
          ? openCode.value.models.map(item => ({ id: item.id, name: item.name, owner: 'OpenCode v2' })) : []),
      ]
      setModels(nextModels)
      setModel(current => current || nextModels[0]?.id || '')
    } catch (loadError) {
      setModelsError(loadError instanceof Error ? loadError.message : t('chat.errors.loadModels'))
    } finally {
      setIsLoadingModels(false)
    }
  }, [t])

  useEffect(() => {
    void loadWorkspace()
  }, [loadWorkspace])
  // Providers or models may have changed on another page; refresh the list each time the page is shown again.
  const shownBefore = useRef(visible)
  useEffect(() => {
    if (visible && !shownBefore.current) void loadWorkspace()
    shownBefore.current = visible
  }, [visible, loadWorkspace])
  // How a reply ended while the page was hidden; the sidebar shows it until the page is shown again.
  const [unseenReply, setUnseenReply] = useState<'done' | 'error' | null>(null)
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const wasSending = useRef(false)
  useEffect(() => { if (visible) setUnseenReply(null) }, [visible])
  // Dialogs are portalled outside the hidden page, so close them when another page is shown.
  useEffect(() => { if (!visible) { setHistoryOpen(false); if (!isSavingPrompt) setEditingPrompt(null) } }, [visible]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (wasSending.current && !isSending && !visibleRef.current) {
      const last = snapshotRef.current.messages.at(-1)
      setUnseenReply(last?.role !== 'assistant' || last.status === 'stopped' ? null : last.status === 'error' ? 'error' : 'done')
    }
    wasSending.current = isSending
  }, [isSending])
  const setChatActivity = useChatActivity(state => state.setState)
  const chatWaiting = isSending && workspaceAgent.running && !!workspaceAgent.snapshot?.permissions.length
  useEffect(() => { setChatActivity(chatWaiting ? 'waiting' : isSending ? 'working' : unseenReply ?? 'idle') }, [chatWaiting, isSending, unseenReply, setChatActivity])
  useEffect(() => () => setChatActivity('idle'), [setChatActivity])

  useEffect(() => {
    mountedRef.current = true
    void initializeHistory()
    const saveBeforeClose = () => {
      if (historyReadyRef.current && !historyBusyRef.current) void saveHistory(snapshotRef.current)
    }
    window.addEventListener('beforeunload', saveBeforeClose)
    return () => {
      mountedRef.current = false
      initializeVersionRef.current += 1
      workspaceVersionRef.current += 1
      const controller = abortControllerRef.current
      abortControllerRef.current = null
      if (controller) snapshotRef.current = { ...snapshotRef.current, messages: snapshotRef.current.messages.map((item, index, all) => index === all.length - 1 && item.role === 'assistant' ? { ...item, status: 'stopped' } : item) }
      controller?.abort()
      window.clearTimeout(persistTimerRef.current)
      window.removeEventListener('beforeunload', saveBeforeClose)
      saveBeforeClose()
    }
  }, [])

  useEffect(() => {
    if (followOutputRef.current) messagesEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'nearest' })
  }, [messages])

  // While a reply is being written the conversation is saved once, shortly after it starts, so the question that
  // was just sent survives a crash. Saving on every change would write the whole conversation again at each pause
  // between chunks; the finished reply is saved by the effect below, and the page saves when it closes.
  useEffect(() => {
    if (!historyReady || historyBusy || !isSending) return
    const timer = window.setTimeout(() => { if (!historyBusyRef.current) void saveHistory(snapshotRef.current) }, 400)
    return () => window.clearTimeout(timer)
  }, [isSending, historyReady, historyBusy]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!historyReady || historyBusy || isSending) return
    persistTimerRef.current = window.setTimeout(() => {
      if (!historyBusyRef.current) void saveHistory(snapshotRef.current)
    }, 400)
    return () => window.clearTimeout(persistTimerRef.current)
  }, [messages, model, promptId, features, input, attachments, savedSystemPrompt, translationTarget, conversation, historyReady, historyBusy, agentState, isSending])

  const addFiles = async (files: FileList | File[]) => {
    if (!historyReadyRef.current || historyBusyRef.current || fileReadRef.current || abortControllerRef.current) return
    const version = workspaceVersionRef.current
    const incoming = Array.from(files)
    if (attachments.reduce((total, item) => total + item.size, 0) + incoming.reduce((total, file) => total + file.size, 0) > MAX_ATTACHMENT_BYTES) {
      setError(t('chat.errors.attachmentsTooLarge'))
      return
    }
    fileReadRef.current = true
    setIsReadingFiles(true)
    setError('')
    const next: ChatAttachment[] = []
    for (const file of incoming) {
      if (version !== workspaceVersionRef.current) break
      if (!visionEnabled && file.type.startsWith('image/')) {
        setError(t('chat.errors.visionDisabled'))
        continue
      }
      try {
        next.push(await createAttachment(file))
      } catch (fileError) {
        if (version !== workspaceVersionRef.current) break
        const message = fileError instanceof Error ? fileError.message : ''
        if (message.startsWith('IMAGE_TOO_LARGE:')) setError(t('chat.errors.imageTooLarge', { name: file.name }))
        else if (message.startsWith('TEXT_TOO_LARGE:')) setError(t('chat.errors.fileTooLarge', { name: file.name }))
        else setError(t('chat.errors.unsupportedFile', { name: file.name }))
      }
    }
    if (version === workspaceVersionRef.current) {
      if (next.length > 0) setAttachments(current => [...current, ...next])
      setIsReadingFiles(false)
      fileReadRef.current = false
    }
  }

  const generateAssistant = async (history: ChatMessage[], forceNewSession = false) => {
    if (!canVerifyModel || !historyReadyRef.current || historyBusyRef.current || abortControllerRef.current || fileReadRef.current) return
    if (nativeChat && history[history.length - 1]?.attachments?.some(file => file.kind === 'image')) {
      setError(t(openCodeModel ? 'chat.openCode.imagesUnsupported' : 'chat.workspace.imagesUnsupported'))
      return
    }

    const assistantId = createId()
    setMessages([...history, { id: assistantId, role: 'assistant', content: '', model }])
    setIsSending(true)

    const controller = new AbortController()
    abortControllerRef.current = controller
    let timeout: number | undefined
    let timedOut = false
    try {
      const activeConfig = await window.electronAPI.config.get()
      if (abortControllerRef.current !== controller) return
      setConfig(activeConfig)
      let skipped: boolean | undefined
      // Free models are resolved against the official catalogue in the main process.
      // They never enter the proxy's account verification or failover paths.
      if (!openCodeModel) {
        if (!modelPrechecked) setVerifyingModel(true)
        timeout = window.setTimeout(() => { timedOut = true; controller.abort() }, (activeConfig.requestTimeout || 120000) * 2 + 10000)
        const verification = await internalInferenceFetch('/v1/models/verify', {
          method: 'POST',
          body: JSON.stringify({ model, recover: false }), signal: controller.signal,
        })
        const verified = await verification.json() as {
          model?: string; recovered?: boolean; skipped?: boolean; error?: { message?: string }
        }
        if (!verification.ok || verified.model !== model || verified.recovered === true) {
          clearPreverifyCache(model)
          const reason = verified.error?.message || t('chat.history.modelUnavailable', { model })
          preverify.report(false, reason)
          throw new Error(reason)
        }
        skipped = verified.skipped
        preverify.report(true, undefined, skipped)
      }
      if (abortControllerRef.current !== controller || controller.signal.aborted) return
      const activeModel = model
      setVerifyingModel(false)
      if (nativeChat) {
        window.clearTimeout(timeout)
        const grants = agentState.selection.workspaceId ? await window.electronAPI.companion.get({ assets: false }) : null
        if (controller.signal.aborted) return
        if (grants) setWorkspaceSnapshot(grants)
        const access = chatWorkspaceIdentity(grants || { workspaces: [], groups: [] }, agentState.selection, activeModel, requestSystemPrompt)
        const resume = !forceNewSession && agentState.access === access ? agentState.sessionId : ''
        const dialogue = toChatApiMessages(history, false).map(message => ({ role: message.role as 'user' | 'assistant', content: String(message.content) }))
        const latest = dialogue[dialogue.length - 1]
        if (!latest || latest.role !== 'user') throw new Error('A workspace request requires a user message')
        await workspaceAgent.execute({
          ...agentState.selection, model: activeModel, prompt: latest.content, systemPrompt: requestSystemPrompt,
          sessionId: resume, history: dialogue.slice(0, -1),
        }, { signal: controller.signal, onUpdate: state => {
          if (abortControllerRef.current !== controller) return
          setAgentState(current => ({ ...current, sessionId: state.sessionId, access }))
          snapshotRef.current = { ...snapshotRef.current, agentSessionId: state.sessionId, agentWorkspaceAccess: access }
          setMessages(current => current.map(message => message.id === assistantId ? { ...message, content: state.text, tools: state.tools, toolStatus: state.tools.length ? 'used' : 'none' } : message))
        } })
        return
      }
      const resetTimeout = () => {
        window.clearTimeout(timeout)
        timeout = window.setTimeout(() => { timedOut = true; controller.abort() }, Math.max(1000, activeConfig.requestTimeout || 60000))
      }
      resetTimeout()
      const sendImages = features.vision === 'enabled' || (features.vision === 'auto' && activeConfig.modelFeatureDefaults?.vision !== 'disabled')
      const apiMessages: ChatApiMessage[] = [
        ...(requestSystemPrompt ? [{ role: 'system' as const, content: requestSystemPrompt }] : []),
        ...toChatApiMessages(history, sendImages, features.vision === 'auto'),
      ]
      const response = await internalInferenceFetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'X-DailyWorkMate-Model-Selection': 'explicit' },
        body: JSON.stringify({
          model: activeModel, messages: apiMessages, stream: true,
          ...(features.vision === 'auto' ? {} : { enable_vision: features.vision === 'enabled' }),
          ...(features.thinking === 'auto' ? {} : { enable_thinking: features.thinking === 'enabled' }),
        }),
        signal: controller.signal,
      })

      // Deltas are gathered and shown a few times a second (lib/streamText) instead of one page update per chunk.
      let content = '', reasoning = ''
      const streamed = createTextThrottle(() => {
        if (abortControllerRef.current !== controller) return
        const text = content, thoughts = reasoning
        setMessages(current => current.map(message => message.id === assistantId ? { ...message, content: text, reasoning: thoughts } : message))
      }, () => streamTextInterval(visibleRef.current))
      // Whatever arrived is shown before the reply is marked finished, stopped or failed.
      try {
        await readChatCompletionStream(response, delta => {
          if (abortControllerRef.current !== controller) return
          content += delta.content || ''; reasoning += delta.reasoning || ''
          streamed.push(content)
        }, resetTimeout)
      } finally { streamed.flush() }
      preverify.report(true, undefined, skipped)
    } catch (sendError) {
      if (abortControllerRef.current !== controller) return
      if (controller.signal.aborted && !timedOut) {
        setMessages(current => current.map(message => (
          message.id === assistantId ? { ...message, status: 'stopped' } : message
        )))
      } else {
        const message = timedOut ? t('chat.errors.timeout') : sendError instanceof Error ? sendError.message : t('chat.errors.send')
        if (!openCodeModel) preverify.report(false, message)
        setMessages(current => current.map(item => (
          item.id === assistantId ? { ...item, status: 'error', error: message } : item
        )))
      }
    } finally {
      window.clearTimeout(timeout)
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null
        setIsSending(false)
        setVerifyingModel(false)
      }
    }
  }

  const sendMessage = async () => {
    const content = input.trim() || (attachments.length > 0 ? t('chat.defaultAttachmentPrompt') : '')
    if (!content || !canVerifyModel || !historyReadyRef.current || historyBusyRef.current || isLoadingModels || abortControllerRef.current || fileReadRef.current) return
    // Checked before the composer is cleared: generateAssistant refuses the same case without adding the message,
    // which lost the typed text and the files (an image with an OpenCode free model).
    if (nativeChat && attachments.some(file => file.kind === 'image')) {
      setError(t(openCodeModel ? 'chat.openCode.imagesUnsupported' : 'chat.workspace.imagesUnsupported'))
      return
    }

    setError('')
    const userMessage: ChatMessage = {
      id: createId(), role: 'user', content, attachments: [...attachments],
    }
    const history = [...messages, userMessage]
    setInput('')
    setAttachments([])
    await generateAssistant(history)
  }

  const regenerateLastResponse = async () => {
    if (isSending || historyBusyRef.current || !historyReadyRef.current) return
    let assistantIndex = -1
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === 'assistant') {
        assistantIndex = index
        break
      }
    }
    if (assistantIndex < 0) return
    setError('')
    setAgentState(current => ({ ...current, sessionId: '' }))
    await generateAssistant(messages.slice(0, assistantIndex), true)
  }

  const editAndResend = async (index: number) => {
    const message = messages[index]
    if (!message || message.role !== 'user' || isSending || historyBusyRef.current || !historyReadyRef.current) return
    const later = messages.length - index - 1
    if (later > 0 && !await confirm(t('chat.editResendConfirm'), t('chat.editResendEffect', { count: later }))) return
    // The chat may have moved on while the question was open.
    const current = snapshotRef.current.messages
    const position = current.findIndex(item => item.id === message.id)
    if (position < 0 || !mountedRef.current || abortControllerRef.current || historyBusyRef.current) return
    setInput(message.content)
    setAttachments(message.attachments ? [...message.attachments] : [])
    setMessages(current.slice(0, position))
    setAgentState(state => ({ ...state, sessionId: '' }))
    setError('')
    window.setTimeout(() => inputRef.current?.focus(), 0)
  }

  const stopWorkspaceWork = () => {
    workspaceVersionRef.current += 1
    const controller = abortControllerRef.current
    if (controller) {
      const stopped = snapshotRef.current.messages.map((item, index, all) => index === all.length - 1 && item.role === 'assistant' ? { ...item, status: 'stopped' as const } : item)
      snapshotRef.current = { ...snapshotRef.current, messages: stopped }
      setMessages(stopped)
    }
    abortControllerRef.current = null
    controller?.abort()
    void workspaceAgent.cancel().catch(failure => console.error('[Chat] Could not stop workspace task:', failure))
    fileReadRef.current = false
    setIsReadingFiles(false)
    setIsSending(false)
    setVerifyingModel(false)
    window.clearTimeout(persistTimerRef.current)
  }

  // The model menu and the model search beside it list the same groups.
  const modelMenuDisabled = !historyReady || historyBusy || isLoadingModels || models.length === 0 || isSending
  const modelLabel = (item: { id: string; name?: string; owner: string }) => (item.name || item.id) + (item.owner ? ` · ${item.owner}` : '')
  const modelMenu = [
    { label: t('freeModels.configured'), items: models.filter(item => !item.id.startsWith('opencode-free/') && !isKiloFreeModel(item.id)) },
    { label: t('freeModels.openCode'), items: models.filter(item => item.id.startsWith('opencode-free/')) },
    { label: t('freeModels.kilo'), items: models.filter(item => isKiloFreeModel(item.id)) },
  ]
  const modelGroups: ModelGroup[] = modelMenu.map(group => ({ label: group.label, options: group.items.map(item => ({ value: item.id, label: modelLabel(item) })) }))
  const chooseModel = (value: string) => { recordRecentModel(value); setModel(value); setModelNotice(''); setAgentState(current => ({ ...current, sessionId: '' })) }

  const changeConversation = async (targetId?: string, clear = false, confirmed = false) => {
    if (!historyReadyRef.current || historyBusyRef.current) return
    if (targetId === conversation.id) { setHistoryOpen(false); return }
    if (clear && !confirmed && !await confirm(t('chat.deleteChatConfirm'))) return
    if (!mountedRef.current || historyBusyRef.current) return
    historyBusyRef.current = true
    setHistoryBusy(true)
    setHistoryError('')
    stopWorkspaceWork()
    const previous = createConversation(snapshotRef.current)
    try {
      await workspaceAgent.cancel()
      const next = targetId ? await chatHistoryStorage.get(targetId) : createConversation({
        messages: [], model: previous.model, promptId: previous.promptId,
        vision: previous.vision, thinking: previous.thinking,
        systemPrompt: prompts.find(prompt => prompt.id === previous.promptId)?.prompt || '', draft: '', draftAttachments: [],
        ...workspaceStateFields(workspaceSelectionFromState(previous)),
      })
      if (!next) throw new Error('Conversation no longer exists')
      // Saving the previous chat and selecting/deleting the next one is one atomic transaction.
      await chatHistoryStorage.transition(next, clear ? undefined : previous, clear ? previous.conversationId : undefined)
      persistChatState(next)
      if (!mountedRef.current) return
      applyConversation(next)
      setHistoryItems(current => updateHistorySummaries(
        clear ? current.filter(item => item.id !== previous.conversationId) : updateHistorySummaries(current, previous), next,
      ))
      setStorageWarning(false)
      setHistoryOpen(false)
      window.setTimeout(() => inputRef.current?.focus(), 0)
    } catch (changeError) {
      console.warn('[Chat] Conversation switch failed:', changeError)
      if (mountedRef.current) {
        setHistoryError(t('chat.history.changeFailed'))
        if (!targetId) {
          applyConversation(createConversation({ messages: [], draft: previous.draft, draftAttachments: previous.draftAttachments, model: previous.model, promptId: previous.promptId, vision: previous.vision, thinking: previous.thinking, systemPrompt: prompts.find(prompt => prompt.id === previous.promptId)?.prompt || '', ...workspaceStateFields(workspaceSelectionFromState(previous)) }))
          setStorageWarning(true); setHistoryOpen(false); setError(t('chat.history.changeFailed'))
        } else setError(t('chat.history.changeFailed'))
      }
    } finally {
      historyBusyRef.current = false
      if (mountedRef.current) setHistoryBusy(false)
    }
  }

  const refreshHistory = async () => {
    if (!historyReadyRef.current) { await initializeHistory(); return }
    setHistoryLoading(true)
    setHistoryError('')
    try {
      const items = await chatHistoryStorage.list()
      if (mountedRef.current) setHistoryItems(updateHistorySummaries(items, createConversation(snapshotRef.current)))
    } catch (loadError) {
      console.warn('[Chat] History list failed:', loadError)
      if (mountedRef.current) setHistoryError(t('chat.history.loadFailed'))
    } finally { if (mountedRef.current) setHistoryLoading(false) }
  }

  const deleteHistory = async (id: string) => {
    // History already presented its deletion confirmation.
    if (id === conversation.id) { await changeConversation(undefined, true, true); return }
    if (historyBusyRef.current) return
    historyBusyRef.current = true
    setHistoryBusy(true)
    setHistoryError('')
    try {
      await chatHistoryStorage.remove(id)
      if (mountedRef.current) setHistoryItems(current => current.filter(item => item.id !== id))
    } catch (deleteError) {
      console.warn('[Chat] History deletion failed:', deleteError)
      if (mountedRef.current) setHistoryError(t('chat.history.deleteFailed'))
    } finally {
      historyBusyRef.current = false
      if (mountedRef.current) setHistoryBusy(false)
    }
  }

  const choosePrompt = async (id: string) => {
    if (id === promptId || !historyReadyRef.current || historyBusyRef.current) return
    historyBusyRef.current = true
    setHistoryBusy(true)
    stopWorkspaceWork()
    const previous = createConversation(snapshotRef.current)
    try {
      await workspaceAgent.cancel()
      const next = await chatHistoryStorage.activeForScope(id) || createConversation({
        messages: [], model: previous.model, promptId: id,
        vision: previous.vision, thinking: previous.thinking,
        systemPrompt: prompts.find(prompt => prompt.id === id)?.prompt || '',
        ...workspaceStateFields(workspaceSelectionFromState(previous)),
      })
      await chatHistoryStorage.transition(next, previous)
      if (!mountedRef.current) return
      applyConversation({ ...next, systemPrompt: prompts.find(prompt => prompt.id === id)?.prompt || '' })
      setHistoryItems(current => updateHistorySummaries(updateHistorySummaries(current, previous), next))
      setStorageWarning(false)
    } catch (error) {
      console.warn('[Chat] Task switch failed:', error)
      if (mountedRef.current) {
        applyConversation(createConversation({ messages: [], model: previous.model, promptId: id, vision: previous.vision, thinking: previous.thinking, systemPrompt: prompts.find(prompt => prompt.id === id)?.prompt || '', ...workspaceStateFields(workspaceSelectionFromState(previous)) }))
        setStorageWarning(true); setError(t('chat.history.changeFailed'))
      }
    } finally {
      historyBusyRef.current = false
      if (mountedRef.current) setHistoryBusy(false)
    }
  }

  const openPromptEditor = (prompt: SystemPrompt) => {
    setEditingPrompt({ ...prompt, groups: prompt.groups ? [...prompt.groups] : undefined })
    setPromptEditorError('')
  }

  const savePrompt = async () => {
    if (!editingPrompt || isSavingPrompt) return
    const name = editingPrompt.name.trim()
    const prompt = editingPrompt.prompt.trim()
    if (!name || !prompt) {
      setPromptEditorError(t('chat.errors.promptRequired'))
      return
    }

    setIsSavingPrompt(true)
    setPromptEditorError('')
    try {
      const updated = await window.electronAPI.prompts.update(editingPrompt.id, {
        name,
        description: editingPrompt.description.trim(),
        prompt,
        emoji: editingPrompt.emoji?.trim() || '✨',
      })
      if (!updated) throw new Error(t('chat.errors.savePrompt'))
      setPrompts(current => current.map(item => item.id === updated.id ? updated : item))
      if (updated.id === promptId) setSavedSystemPrompt(updated.prompt)
      setEditingPrompt(null)
    } catch (saveError) {
      setPromptEditorError(saveError instanceof Error ? saveError.message : t('chat.errors.savePrompt'))
    } finally {
      setIsSavingPrompt(false)
    }
  }

  const stopGeneration = () => abortControllerRef.current?.abort()
  // Ctrl+N new chat, Ctrl+H history, Esc stops the reply (after closing any open menu). See the shortcut list (Ctrl+/).
  useShortcuts(visible, [
    { keys: 'Mod+N', run: () => { if (historyReady && !historyBusy) void changeConversation() } },
    { keys: 'Mod+H', run: () => { if (!historyBusy) { setHistoryOpen(true); void refreshHistory() } } },
    { keys: 'Escape', when: event => isSending && !popoverOpen() && !inOtherField(event.target, inputRef.current), run: stopGeneration },
  ])
  const copyMessage = async (content: string) => {
    try { await navigator.clipboard.writeText(content); toast({ title: t('chat.copy'), description: '✓' }) } catch { setError(t('chat.errors.copy')) }
  }

  return (
    <div data-chat-ready={historyReady && !historyBusy} className="chat-page flex min-h-[calc(100dvh-var(--surface-chrome-height))] flex-col gap-[var(--surface-gap)] lg:h-[calc(100vh-var(--surface-chrome-height))] lg:min-h-[560px]">
      <PageHeader
        icon={Bot}
        title={t('chat.title')}
        description={t('chat.description')}
        actions={<>
          <Button variant="outline" size="sm" title={t('chat.history.title') + ' (' + shortcutLabel('Mod+H') + ')'} aria-keyshortcuts="Control+H" onClick={() => { setHistoryOpen(true); void refreshHistory() }} disabled={historyBusy}>
            <History className="mr-2 h-4 w-4" />{t('chat.history.title')}
          </Button>
          <Button variant="outline" size="sm" title={t('chat.newChat') + ' (' + shortcutLabel('Mod+N') + ')'} aria-keyshortcuts="Control+N" onClick={() => void changeConversation()} disabled={!historyReady || historyBusy}>
            <Plus className="mr-2 h-4 w-4" />{t('chat.newChat')}
          </Button>
          <Button variant="outline" size="sm" title={t('chat.deleteChat')} onClick={() => void changeConversation(undefined, true)} disabled={!historyReady || historyBusy || (messages.length === 0 && !input && attachments.length === 0 && !isReadingFiles && !isSending)}>
            <Trash2 className="mr-2 h-4 w-4" />{t('chat.deleteChat')}
          </Button>
        </>}
      />

      {!historyReady && <p role="status" className="text-sm text-muted-foreground">{historyError || t('chat.history.loading')}</p>}
      {!isLoadingModels && model && !modelAvailable && <p role="alert" className="text-sm text-destructive">{t('chat.history.modelUnavailable', { model })}</p>}
      {modelsError && <LoadError message={modelsError} onRetry={() => { void loadWorkspace() }} retrying={isLoadingModels} />}
      {openCodeModelsError && <LoadError message={openCodeModelsError} onRetry={() => { void loadWorkspace(true) }} retrying={isLoadingModels} />}
      {kiloModelsError && <LoadError message={kiloModelsError} onRetry={() => { void loadWorkspace(true) }} retrying={isLoadingModels} />}

      <div className="glass-card px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-3">
          <div className="flex w-full min-w-0 flex-none items-center gap-2 sm:w-auto">
          <Select value={model} onValueChange={chooseModel} disabled={modelMenuDisabled}>
            <SelectTrigger className="w-full min-w-0 sm:w-[220px]" aria-label={t('chat.selectModel')}><SelectValue placeholder={t('chat.selectModel')} /></SelectTrigger>
            <SelectContent>
              {model && !modelAvailable && <SelectItem value={model} disabled>{model} · {t('chat.history.unavailable')}</SelectItem>}
              {modelMenu.filter(group => group.items.length).map(group => <SelectGroup key={group.label}><SelectLabel>{group.label}</SelectLabel>{group.items.map(item => <SelectItem key={item.id} value={item.id}>{modelLabel(item)}</SelectItem>)}</SelectGroup>)}
            </SelectContent>
          </Select>
          <ModelSearch groups={modelGroups} value={model} onChange={chooseModel} disabled={modelMenuDisabled} />
          <Button variant="outline" size="icon" onClick={() => { clearPreverifyCache(); void loadWorkspace(true) }} disabled={historyBusy || isLoadingModels || isSending} title={t('chat.refreshModels')} aria-label={t('chat.refreshModels')}>
            <RefreshCw className={cn('h-4 w-4', isLoadingModels && 'animate-spin')} />
          </Button>
          {!openCodeModel && <ModelCheckBadge state={preverify} onRecheck={preverify.recheck} />}
          </div>
          <div className="hidden h-6 w-px bg-border sm:block" aria-hidden="true" />
          <div title={nativeChat ? t(openCodeModel ? 'chat.openCode.defaultCapabilities' : 'chat.workspace.defaultCapabilities') : t('modelFeatures.chatHint') + (!visionEnabled ? ' ' + t('chat.visionOffHint') : '')}>
            <ModelFeatureControls compact value={features} onChange={setFeatures} disabled={!historyReady || historyBusy || isSending || nativeChat} />
          </div>
          <ChatWorkspaceAccess key={visible ? 'shown' : 'hidden'} separator selection={agentState.selection} disabled={!historyReady || historyBusy || isSending || workspaceAgent.running} snapshot={workspaceSnapshot || undefined} onSnapshot={setWorkspaceSnapshot} onChange={(selection: ChatWorkspaceSelection) => { setAgentState({ selection, sessionId: '', access: '' }); workspaceAgent.reset(); setError('') }} />
        </div>
        {openCodeModel && <p className="mt-2 text-xs text-muted-foreground">{t('chat.openCode.note')}</p>}
        {isKiloFreeModel(model) && <p className="mt-2 text-xs text-muted-foreground">{t('freeModels.kiloPrivacy')}</p>}
      </div>

      <div className={cn('grid min-h-[440px] flex-1 gap-[var(--surface-gap)] lg:min-h-0', !tasksCollapsed && 'lg:grid-cols-[15rem_minmax(0,1fr)]')}>
        <Card className={cn('hidden min-h-0 flex-col overflow-hidden', !tasksCollapsed && 'lg:flex')}>
          <div className="flex items-center gap-2 border-b px-5 py-3.5 font-semibold" title={t('chat.tasksHint')}>
            <Sparkles className="h-4 w-4 text-primary" />{t('chat.tasks')}
            <Button variant="ghost" size="icon" className="ml-auto h-7 w-7" onClick={() => toggleTasks(true)} title={t('chat.collapseTasks')} aria-label={t('chat.collapseTasks')}><PanelLeftClose className="h-4 w-4" /></Button>
          </div>
          <div className="flex-1 space-y-2 overflow-y-auto p-3">
            <button
              data-task="free"
              onClick={() => choosePrompt('')}
              disabled={!historyReady || historyBusy || isSending}
              title={t('chat.freeChatHint')}
              className={cn('w-full rounded-lg border px-3 py-2.5 text-left transition-colors hover:bg-muted/60', !promptId && 'border-primary bg-primary/5')}
            >
              <div className="text-sm font-medium">💬 {t('chat.freeChat')}</div>
            </button>
            {prompts.map(prompt => (
              <div key={prompt.id} className="group relative">
                <button
                  onClick={() => choosePrompt(prompt.id)}
                  disabled={!historyReady || historyBusy || isSending}
                  title={prompt.description}
                  className={cn('w-full rounded-lg border px-3 py-2.5 pr-10 text-left transition-colors hover:bg-muted/60', promptId === prompt.id && 'border-primary bg-primary/5')}
                >
                  <div className="text-sm font-medium">{prompt.emoji || '✨'} {prompt.name}</div>
                  <div className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{prompt.description}</div>
                </button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute right-1 top-1 h-8 w-8 opacity-60 hover:opacity-100"
                  onClick={() => openPromptEditor(prompt)}
                  title={t('chat.editPrompt')}
                >
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        </Card>

        <Card className="flex min-h-0 flex-col overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {tasksCollapsed && <Button variant="ghost" size="icon" className="hidden h-8 w-8 lg:inline-flex" onClick={() => toggleTasks(false)} title={t('chat.showTasks')} aria-label={t('chat.showTasks')}><PanelLeftOpen className="h-4 w-4" /></Button>}
              <Badge variant={selectedPrompt ? 'default' : 'secondary'} className="max-w-[320px] truncate">
                {selectedPrompt ? `${selectedPrompt.emoji || '✨'} ${selectedPrompt.name}` : effectiveSystemPrompt ? t('chat.history.savedPrompt') : `💬 ${t('chat.freeChat')}`}
              </Badge>
              {isTranslation && <Select value={translationTarget} onValueChange={value => { const target = value as TranslationTarget; setTranslationTarget(target); rememberTranslationTarget(target); setAgentState(current => ({ ...current, sessionId: '' })) }} disabled={!historyReady || historyBusy || isSending}>
                <SelectTrigger className="h-8 w-[180px]" aria-label={t('chat.translationTarget')}><Languages className="mr-1 h-3.5 w-3.5 shrink-0" /><SelectValue /></SelectTrigger>
                <SelectContent>
                  {TRANSLATION_TARGETS.map(target => <SelectItem key={target.id} value={target.id}>{target.id === 'auto' ? t('chat.translationAuto') : target.label}</SelectItem>)}
                </SelectContent>
              </Select>}
            </div>
            <Select value={promptId || 'none'} onValueChange={value => choosePrompt(value === 'none' ? '' : value)} disabled={!historyReady || historyBusy || isSending}>
              <SelectTrigger className={cn('w-full sm:w-[190px]', !tasksCollapsed && 'lg:hidden')} aria-label={t('chat.tasks')}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">{t('chat.freeChat')}</SelectItem>
                {prompts.map(prompt => <SelectItem key={prompt.id} value={prompt.id}>{prompt.emoji} {prompt.name}</SelectItem>)}
              </SelectContent>
            </Select>
            {selectedPrompt && <Button className={cn(!tasksCollapsed && 'lg:hidden')} variant="outline" size="sm" disabled={isSending} onClick={() => openPromptEditor(selectedPrompt)}><Pencil className="mr-1 h-3 w-3" />{t('common.edit')}</Button>}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6" onScroll={event => { const el = event.currentTarget; followOutputRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100 }}>
            {messages.length === 0 ? (
              <div className="flex h-full min-h-[260px] flex-col items-center justify-center text-center">
                <div className="mb-4 rounded-2xl bg-primary/10 p-4"><Bot className="h-9 w-9 text-primary" /></div>
                <h3 className="text-lg font-semibold">{t('chat.emptyTitle')}</h3>
                {!isLoadingModels && !modelsError && models.length === 0 && (
                  <div className="mt-5 flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning">
                    <AlertCircle className="h-4 w-4" />{t('chat.noModels')}
                    <JumpLink to="/connections/providers">{t('chat.addModels')}</JumpLink>
                  </div>
                )}
              </div>
            ) : (
              <div className="mx-auto max-w-4xl space-y-5">
                {messages.map((message, index) => (
                  <div key={message.id} className={cn('flex gap-3', message.role === 'user' && 'justify-end')}>
                    {message.role === 'assistant' && <div className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10"><Bot className="h-4 w-4 text-primary" /></div>}
                    <div className={cn('group min-w-0 max-w-[85%] rounded-2xl px-4 py-3 text-sm [overflow-wrap:anywhere]', message.role === 'user' ? 'bg-primary text-primary-foreground' : 'border bg-muted/35')}>
                      {message.attachments && message.attachments.length > 0 && (
                        <div className="mb-3 flex flex-wrap gap-2">
                          {message.attachments.map(item => item.kind === 'image' ? (
                            <img key={item.id} src={item.content} alt={item.name} className="max-h-48 max-w-full rounded-lg object-contain sm:max-w-[260px]" />
                          ) : (
                            <div key={item.id} className="flex items-center gap-2 rounded-md bg-primary-foreground/15 px-2 py-1 text-xs"><FileText className="h-3.5 w-3.5" />{item.name}</div>
                          ))}
                        </div>
                      )}
                      {message.reasoning && (
                        <details className="mb-3 rounded-md border border-current/15 p-2 text-xs opacity-75">
                          <summary className="cursor-pointer">{t('chat.reasoning')}</summary>
                          <div className="mt-2 whitespace-pre-wrap">{message.reasoning}</div>
                        </details>
                      )}
                      {message.content ? <MessageMarkdown text={message.content} /> : message.status ? (message.status === 'stopped' ? <span className="text-muted-foreground">{t('chat.stopped')}</span> : null) : isSending && index === messages.length - 1 ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <span className="text-muted-foreground">{t('chat.emptyResponse')}</span>}
                      {message.status === 'error' && <div role="alert" className="mt-2 whitespace-pre-wrap break-words text-sm text-destructive"><ErrorText error={message.error || t('chat.failedMessage')} rateLimitMessage={message.model?.startsWith('opencode-free/') ? t('chat.openCode.rateLimit') : undefined} />{message.error === t('chat.errors.timeout') && <> <JumpLink to="/api/service?tab=advanced">{t('chat.adjustTimeout')}</JumpLink></>}</div>}
                      {!!message.tools?.length && <WorkspaceAgentStatus snapshot={{ sessionId: '', running: isSending && index === messages.length - 1, text: message.content, error: '', tools: message.tools, permissions: [] }} />}
                      {(message.content || message.status || message.reasoning) && !isSending && (
                        <div className={cn('mt-2 flex items-center gap-3 text-xs', message.role === 'assistant' ? 'text-muted-foreground' : 'text-primary-foreground/75')}>
                          {message.role === 'assistant' ? (
                            <>
                              <button className="flex items-center gap-1 hover:underline" onClick={() => void copyMessage(message.content)}>
                                <Copy className="h-3 w-3" />{t('chat.copy')}
                              </button>
                              {index === messages.length - 1 && (
                                <button className="flex items-center gap-1 hover:underline" onClick={() => void regenerateLastResponse()}>
                                  <RotateCcw className="h-3 w-3" />{t('chat.regenerate')}
                                </button>
                              )}
                              {index === messages.length - 1 && message.content && <button className="hover:underline" onClick={() => void generateAssistant([...messages, { id: createId(), role: 'user', content: t('chat.continuePrompt') }])}>{t('chat.continue')}</button>}
                            </>
                          ) : (
                            <button className="flex items-center gap-1 hover:underline" onClick={() => void editAndResend(index)}>
                              <Pencil className="h-3 w-3" />{t('chat.editResend')}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
                <div ref={messagesEndRef} />
              </div>
            )}
          </div>

          <div
            className={cn('border-t px-6 py-4 transition-colors', isDragging && 'bg-primary/10')}
            onDragEnter={event => { event.preventDefault(); setIsDragging(true) }}
            onDragOver={event => event.preventDefault()}
            onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setIsDragging(false) }}
            onDrop={event => { event.preventDefault(); setIsDragging(false); void addFiles(event.dataTransfer.files) }}
          >
            {verifyingModel && <div role="status" className="mb-3 flex items-center gap-2 text-sm text-muted-foreground"><LoaderCircle className="h-4 w-4 animate-spin" />{t('chat.verify.inProgress')}</div>}
            {modelNotice && <div role="status" className="mb-3 rounded-md bg-muted px-3 py-2 text-sm">{modelNotice}</div>}
            {isSending && <WorkspaceAgentStatus snapshot={workspaceAgent.snapshot} showTools={false} onReply={workspaceAgent.reply} />}
            {workspaceAgent.error && isSending && <div role="alert" className="mb-2 text-destructive"><ErrorText error={workspaceAgent.error} /></div>}
            {error && <div role="alert" className="mb-3 flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /><ErrorText error={error} /></div>}
            {storageWarning && <p role="status" className="mb-2 text-xs text-destructive">{t('chat.storageWarning')}</p>}
            {attachments.length > 0 && (
              <div className="mb-3 flex flex-wrap gap-2">
                {attachments.map(item => (
                  <div key={item.id} className="flex max-w-[260px] items-center gap-2 rounded-lg border bg-muted/40 px-2 py-1.5 text-xs">
                    {item.kind === 'image' ? <ImageIcon className="h-4 w-4 text-primary" /> : <FileText className="h-4 w-4 text-primary" />}
                    <div className="min-w-0"><div className="truncate font-medium">{item.name}</div><div className="text-muted-foreground">{formatBytes(item.size)}</div></div>
                    <button aria-label={t('chat.removeAttachment', { name: item.name })} className="-my-1 -mr-1 shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60" onClick={() => setAttachments(current => current.filter(file => file.id !== item.id))}><X className="h-3.5 w-3.5" /></button>
                  </div>
                ))}
              </div>
            )}
            <div className="mx-auto flex max-w-4xl items-end gap-2">
              <input ref={fileInputRef} type="file" aria-label={t('chat.attach')} multiple accept={FILE_ACCEPT} className="hidden" onChange={event => { if (event.target.files) void addFiles(event.target.files); event.target.value = '' }} />
              <Button variant="outline" size="icon" onClick={() => fileInputRef.current?.click()} disabled={!historyReady || historyBusy || isSending || isReadingFiles} title={t('chat.attach') + ' · ' + t('chat.attachmentHint')}>
                <Paperclip className="h-4 w-4" />
              </Button>
              <Textarea
                ref={inputRef}
                aria-label={t('chat.placeholder')}
                value={input}
                onChange={event => setInput(event.target.value)}
                onPaste={event => {
                  // Pasted files and screenshots become attachments; plain text pastes as usual, also when the
                  // clipboard carries a picture of that text beside it (spreadsheet cells, slides).
                  if (!event.clipboardData.files.length || event.clipboardData.getData('text/plain')) return
                  event.preventDefault()
                  void addFiles(event.clipboardData.files)
                }}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                    event.preventDefault()
                    void sendMessage()
                  }
                }}
                placeholder={isDragging ? t('chat.dropFiles') : t('chat.placeholder')}
                className="max-h-44 min-h-[44px] resize-none"
                disabled={!historyReady || historyBusy}
              />
              {isSending ? (
                <Button variant="destructive" size="icon" onClick={stopGeneration} title={t('chat.stop')}><Square className="h-4 w-4" /></Button>
              ) : (
                <Button size="icon" onClick={() => void sendMessage()} disabled={!historyReady || historyBusy || (!input.trim() && attachments.length === 0) || !canVerifyModel || isLoadingModels || isReadingFiles} title={t('chat.send')}><Send className="h-4 w-4" /></Button>
              )}
            </div>
          </div>
        </Card>
      </div>

      <ChatHistoryDialog open={historyOpen} onOpenChange={setHistoryOpen} items={historyItems} activeId={conversation.id}
        busy={historyBusy} loading={historyLoading} error={historyError} onLoad={id => void changeConversation(id)}
        onDelete={deleteHistory} onRefresh={() => void refreshHistory()} scopeLabel={item => prompts.find(prompt => prompt.id === item.promptId)?.name || t('chat.freeChat')} />

      <Dialog open={Boolean(editingPrompt)} onOpenChange={open => { if (!open && !isSavingPrompt) { setEditingPrompt(null); setPromptEditorError('') } }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('chat.editPrompt')}</DialogTitle>
            <DialogDescription>{t('chat.editPromptHint')}</DialogDescription>
          </DialogHeader>
          {editingPrompt && (
            <div className="grid gap-4 py-2">
              <div className="grid grid-cols-[90px_minmax(0,1fr)] gap-3">
                <div className="space-y-2">
                  <Label htmlFor="prompt-emoji">{t('chat.promptEmoji')}</Label>
                  <Input
                    id="prompt-emoji"
                    value={editingPrompt.emoji || ''}
                    onChange={event => setEditingPrompt(current => current ? { ...current, emoji: event.target.value } : current)}
                    maxLength={8}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="prompt-name">{t('chat.promptName')}</Label>
                  <Input
                    id="prompt-name"
                    value={editingPrompt.name}
                    onChange={event => setEditingPrompt(current => current ? { ...current, name: event.target.value } : current)}
                    maxLength={120}
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="prompt-description">{t('chat.promptDescription')}</Label>
                <Input
                  id="prompt-description"
                  value={editingPrompt.description}
                  onChange={event => setEditingPrompt(current => current ? { ...current, description: event.target.value } : current)}
                  maxLength={240}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="prompt-content">{t('chat.promptContent')}</Label>
                <Textarea
                  id="prompt-content"
                  value={editingPrompt.prompt}
                  onChange={event => setEditingPrompt(current => current ? { ...current, prompt: event.target.value } : current)}
                  className="min-h-[220px] resize-y"
                />
              </div>
            </div>
          )}
          {promptEditorError && (
            <div className="flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />{promptEditorError}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => { setEditingPrompt(null); setPromptEditorError('') }} disabled={isSavingPrompt}>{t('common.cancel')}</Button>
            <Button onClick={() => void savePrompt()} disabled={isSavingPrompt || !editingPrompt?.name.trim() || !editingPrompt?.prompt.trim()}>
              {isSavingPrompt && <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />}
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export default Chat
