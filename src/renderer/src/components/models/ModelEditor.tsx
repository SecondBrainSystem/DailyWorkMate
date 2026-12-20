/**
 * Model Editor Component
 * Manages default and custom models for a provider
 */

import { useState, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/hooks/use-toast'
import { useProvidersStore } from '@/stores/providersStore'
import type { EffectiveModel } from '@/types/electron'
import { Plus, Trash2, RotateCcw, Loader2, Search, Check, Square } from 'lucide-react'
import { cn } from '@/lib/utils'

interface ModelEditorProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  providerId: string
  providerName: string
}

export function ModelEditor({
  open,
  onOpenChange,
  providerId,
  providerName,
}: ModelEditorProps) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const setModelsLastUpdated = useProvidersStore((state) => state.setModelsLastUpdated)

  const [models, setModels] = useState<EffectiveModel[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false)
  const [newDisplayName, setNewDisplayName] = useState('')
  const [newActualModelId, setNewActualModelId] = useState('')
  const [isAdding, setIsAdding] = useState(false)
  const [isResetting, setIsResetting] = useState(false)
  const [deletingModel, setDeletingModel] = useState<string | null>(null)
  const [pendingConfirm, setPendingConfirm] = useState<{ kind: 'reset' } | { kind: 'delete'; name: string } | { kind: 'bulk'; names: string[] } | null>(null)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null)

  useEffect(() => {
    if (open) {
      setQuery('')
      setSelected(new Set())
      loadModels()
    }
  }, [open, providerId])

  const loadModels = async () => {
    setIsLoading(true)
    try {
      const effectiveModels = await window.electronAPI.providers.getEffectiveModels(providerId)
      setModels(effectiveModels || [])
    } catch (error) {
      console.error('Failed to load models:', error)
      toast({
        title: t('common.error'),
        description: error instanceof Error ? error.message : 'Failed to load models',
        variant: 'destructive',
      })
    } finally {
      setIsLoading(false)
    }
  }

  // Search narrows both tables; selection keeps only models that still exist.
  const matches = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    return models.filter(model => words.every(word => model.displayName.toLowerCase().includes(word) || model.actualModelId.toLowerCase().includes(word)))
  }, [models, query])
  const defaultModels = matches.filter(m => !m.isCustom)
  const customModels = matches.filter(m => m.isCustom)
  const selectedNames = models.filter(model => selected.has(model.displayName)).map(model => model.displayName)
  const allMatchesSelected = matches.length > 0 && matches.every(model => selected.has(model.displayName))
  const toggleSelected = (name: string) => setSelected(current => {
    const next = new Set(current)
    if (next.has(name)) next.delete(name)
    else next.add(name)
    return next
  })
  const toggleAllMatches = () => setSelected(current => allMatchesSelected
    ? new Set([...current].filter(name => !matches.some(model => model.displayName === name)))
    : new Set([...current, ...matches.map(model => model.displayName)]))

  /** One confirmation, then each model in turn; failures are listed instead of stopping the rest. */
  const handleRemoveSelected = async (names: string[]) => {
    setBulkProgress({ done: 0, total: names.length })
    const failures: string[] = []
    let latest: EffectiveModel[] | undefined
    for (const [index, name] of names.entries()) {
      try {
        const result = await window.electronAPI.providers.removeModel(providerId, name)
        if (!result.success) throw new Error(result.error || t('modelEditor.removeError'))
        latest = result.models
      } catch (error) {
        failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
      setBulkProgress({ done: index + 1, total: names.length })
    }
    if (latest) setModels(latest)
    else await loadModels()
    setSelected(current => new Set([...current].filter(name => failures.some(failure => failure.startsWith(`${name}:`)))))
    setModelsLastUpdated(Date.now())
    setBulkProgress(null)
    const removed = names.length - failures.length
    if (failures.length) {
      toast({ title: t('modelEditor.bulkPartial', { removed, failed: failures.length }), description: failures.slice(0, 5).join('\n'), variant: 'destructive' })
    } else {
      toast({ title: t('common.success'), description: t('modelEditor.bulkRemoved', { count: removed }) })
    }
  }

  const handleAddModel = async () => {
    if (!newDisplayName.trim()) {
      toast({
        title: t('common.error'),
        description: t('modelEditor.nameRequired'),
        variant: 'destructive',
      })
      return
    }

    if (!newActualModelId.trim()) {
      toast({
        title: t('common.error'),
        description: t('modelEditor.idRequired'),
        variant: 'destructive',
      })
      return
    }

    if (models.some(m => m.displayName === newDisplayName.trim())) {
      toast({
        title: t('common.error'),
        description: t('modelEditor.nameExists'),
        variant: 'destructive',
      })
      return
    }

    setIsAdding(true)
    try {
      const result = await window.electronAPI.providers.addCustomModel(providerId, {
        displayName: newDisplayName.trim(),
        actualModelId: newActualModelId.trim(),
      })

      if (result.success) {
        setModels(result.models)
        setNewDisplayName('')
        setNewActualModelId('')
        setIsAddDialogOpen(false)
        setModelsLastUpdated(Date.now())
        toast({
          title: t('common.success'),
          description: t('modelEditor.addSuccess'),
        })
      } else {
        throw new Error(result.error || 'Failed to add model')
      }
    } catch (error) {
      console.error('Failed to add model:', error)
      toast({
        title: t('common.error'),
        description: error instanceof Error ? error.message : t('modelEditor.addError'),
        variant: 'destructive',
      })
    } finally {
      setIsAdding(false)
    }
  }

  const handleRemoveModel = async (modelName: string) => {
    setDeletingModel(modelName)
    try {
      const result = await window.electronAPI.providers.removeModel(providerId, modelName)

      if (result.success) {
        setModels(result.models)
        setModelsLastUpdated(Date.now())
        toast({
          title: t('common.success'),
          description: t('modelEditor.removeSuccess'),
        })
      } else {
        throw new Error(result.error || 'Failed to remove model')
      }
    } catch (error) {
      console.error('Failed to remove model:', error)
      toast({
        title: t('common.error'),
        description: error instanceof Error ? error.message : t('modelEditor.removeError'),
        variant: 'destructive',
      })
    } finally {
      setDeletingModel(null)
    }
  }

  const handleResetModels = async () => {
    setIsResetting(true)
    try {
      const result = await window.electronAPI.providers.resetModels(providerId)

      if (result.success) {
        setModels(result.models)
        setModelsLastUpdated(Date.now())
        toast({
          title: t('common.success'),
          description: t('modelEditor.resetSuccess'),
        })
      } else {
        throw new Error(result.error || 'Failed to reset models')
      }
    } catch (error) {
      console.error('Failed to reset models:', error)
      toast({
        title: t('common.error'),
        description: error instanceof Error ? error.message : t('modelEditor.resetError'),
        variant: 'destructive',
      })
    } finally {
      setIsResetting(false)
    }
  }

  const renderModelTable = (modelList: EffectiveModel[], _isCustom: boolean) => {
    if (modelList.length === 0) {
      return (
        <div className="rounded-xl border border-dashed py-8 text-center text-muted-foreground">
          <p className="text-sm">{t('modelEditor.noModels')}</p>
        </div>
      )
    }

    return (
      <div className="overflow-x-auto rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow className="bg-muted/40 hover:bg-muted/40">
              <TableHead className="w-[44px]"><span className="sr-only">{t('modelEditor.select')}</span></TableHead>
              <TableHead>{t('modelEditor.displayName')}</TableHead>
              <TableHead>{t('modelEditor.actualModelId')}</TableHead>
              <TableHead className="w-[80px]">{t('modelEditor.actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {modelList.map((model) => {
              const isDeleting = deletingModel === model.displayName
              const showBoth = model.displayName !== model.actualModelId

              return (
                <TableRow key={model.displayName} className={cn(selected.has(model.displayName) && 'bg-primary/5')} aria-selected={selected.has(model.displayName)}>
                  <TableCell>
                    <button type="button" role="checkbox" aria-checked={selected.has(model.displayName)} aria-label={t('modelEditor.selectModel', { model: model.displayName })}
                      className="flex h-6 w-6 items-center justify-center rounded" disabled={bulkProgress !== null} onClick={() => toggleSelected(model.displayName)} data-model-select={model.displayName}>
                      {selected.has(model.displayName) ? <Check className="h-4 w-4 text-primary" /> : <Square className="h-4 w-4 text-muted-foreground" />}
                    </button>
                  </TableCell>
                  <TableCell>
                    <code className="font-mono text-[0.8125rem]">{model.displayName}</code>
                  </TableCell>
                  <TableCell>
                    <code className="font-mono text-[0.8125rem] text-muted-foreground">
                      {showBoth ? model.actualModelId : model.displayName}
                    </code>
                  </TableCell>
                  <TableCell>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setPendingConfirm({ kind: 'delete', name: model.displayName })}
                      disabled={isDeleting}
                      className="h-8 w-8 text-destructive hover:text-destructive hover:bg-destructive/10"
                      aria-label={`${t('common.delete')} ${model.displayName}`}
                      title={t('common.delete')}
                    >
                      {isDeleting ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Trash2 className="h-4 w-4" />
                      )}
                    </Button>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>
    )
  }

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-3xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {t('modelEditor.title', { name: providerName })}
            </DialogTitle>
            <DialogDescription>
              {t('modelEditor.warningMessage')}
            </DialogDescription>
          </DialogHeader>

          {isLoading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <div className="space-y-6 mt-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[12rem] flex-1">
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input value={query} onChange={event => setQuery(event.target.value)} placeholder={t('modelEditor.search')} aria-label={t('modelEditor.search')} className="pl-9" data-model-editor-search="" />
                </div>
                <Button variant="ghost" size="sm" className="h-9 gap-2" onClick={toggleAllMatches} disabled={matches.length === 0 || bulkProgress !== null}>
                  {allMatchesSelected ? <Check className="h-4 w-4" /> : <Square className="h-4 w-4" />}
                  {t(query.trim() ? 'modelEditor.selectMatches' : 'modelEditor.selectAll', { count: matches.length })}
                </Button>
                <Button variant="destructive" size="sm" className="h-9 gap-2" disabled={selectedNames.length === 0 || bulkProgress !== null}
                  onClick={() => setPendingConfirm({ kind: 'bulk', names: selectedNames })} data-model-bulk-delete={selectedNames.length}>
                  {bulkProgress ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                  {bulkProgress ? t('modelEditor.bulkProgress', bulkProgress) : t('modelEditor.deleteSelected', { count: selectedNames.length })}
                </Button>
              </div>
              {query.trim() && matches.length === 0 && <p className="text-sm text-muted-foreground">{t('modelEditor.noMatches', { query: query.trim() })}</p>}
              <section className="space-y-2">
                <h3 className="flex items-center gap-2 text-sm font-semibold">
                  {t('modelEditor.defaultModels')}
                  <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">{defaultModels.length}</span>
                </h3>
                {renderModelTable(defaultModels, false)}
              </section>

              <section className="space-y-2">
                <h3 className="flex items-center gap-2 text-sm font-semibold">
                  {t('modelEditor.customModels')}
                  <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">{customModels.length}</span>
                </h3>
                {renderModelTable(customModels, true)}
              </section>
            </div>
          )}

          <DialogFooter className="mt-4 border-t pt-4">
            <div className="flex w-full flex-wrap justify-between gap-2">
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  onClick={() => setIsAddDialogOpen(true)}
                  disabled={isLoading}
                >
                  <Plus className="h-4 w-4 mr-2" />
                  {t('modelEditor.addModel')}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => setPendingConfirm({ kind: 'reset' })}
                  disabled={isLoading || isResetting}
                >
                  {isResetting ? (
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  ) : (
                    <RotateCcw className="h-4 w-4 mr-2" />
                  )}
                  {t('modelEditor.resetDefault')}
                </Button>
              </div>
              <Button
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                {t('modelEditor.cancel')}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={isAddDialogOpen} onOpenChange={setIsAddDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('modelEditor.addDialogTitle')}</DialogTitle>
          </DialogHeader>

          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="displayName">{t('modelEditor.displayNameLabel')}</Label>
              <Input
                id="displayName"
                placeholder={t('modelEditor.displayNamePlaceholder')}
                value={newDisplayName}
                onChange={(e) => setNewDisplayName(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                {t('modelEditor.displayNameHelp')}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="actualModelId">{t('modelEditor.actualIdLabel')}</Label>
              <Input
                id="actualModelId"
                placeholder={t('modelEditor.actualIdPlaceholder')}
                value={newActualModelId}
                onChange={(e) => setNewActualModelId(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                {t('modelEditor.actualIdHelp')}
              </p>
            </div>
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setIsAddDialogOpen(false)
                setNewDisplayName('')
                setNewActualModelId('')
              }}
              disabled={isAdding}
            >
              {t('modelEditor.cancel')}
            </Button>
            <Button onClick={handleAddModel} disabled={isAdding}>
              {isAdding ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  {t('common.loading')}
                </>
              ) : (
                t('modelEditor.add')
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!pendingConfirm}
        onOpenChange={open => { if (!open) setPendingConfirm(null) }}
        destructive
        title={pendingConfirm?.kind === 'reset' ? t('modelEditor.resetDefault') : pendingConfirm?.kind === 'bulk' ? t('modelEditor.deleteSelected', { count: pendingConfirm.names.length }) : t('modelEditor.delete')}
        description={pendingConfirm?.kind === 'reset' ? t('modelEditor.confirmReset') : pendingConfirm?.kind === 'bulk' ? t('modelEditor.confirmBulkDelete', { count: pendingConfirm.names.length }) : t('modelEditor.confirmDelete')}
        confirmLabel={pendingConfirm?.kind === 'reset' ? t('modelEditor.resetDefault') : t('modelEditor.delete')}
        onConfirm={() => {
          const action = pendingConfirm
          setPendingConfirm(null)
          if (action?.kind === 'reset') void handleResetModels()
          else if (action?.kind === 'delete') void handleRemoveModel(action.name)
          else if (action?.kind === 'bulk') void handleRemoveSelected(action.names)
        }}
      >
        {pendingConfirm?.kind === 'delete' && (
          <code className="block truncate rounded-lg bg-muted px-3 py-2 font-mono text-[0.8125rem]">{pendingConfirm.name}</code>
        )}
        {pendingConfirm?.kind === 'bulk' && (
          <ul className="max-h-40 space-y-1 overflow-auto rounded-lg bg-muted px-3 py-2 font-mono text-[0.8125rem]">
            {pendingConfirm.names.slice(0, 50).map(name => <li key={name} className="truncate">{name}</li>)}
            {pendingConfirm.names.length > 50 && <li className="text-muted-foreground">{t('modelEditor.andMore', { count: pendingConfirm.names.length - 50 })}</li>}
          </ul>
        )}
      </ConfirmDialog>
    </>
  )
}

export default ModelEditor
