import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import { ArrowDown, ArrowUp, GitBranch, GripVertical, Plus, Save, Trash2, X } from 'lucide-react'
import { Card, CardContent, CardHeading } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { LoadError } from '@/components/ui/load-error'
import { useToast } from '@/hooks/use-toast'
import { useNavigationStore } from '@/stores/navigationStore'
import {
  GROUP_PREFIX, ROUTING_GROUP_LIMITS, ROUTING_GROUP_STRATEGIES, validateRoutingGroups, isRoutingGroupModel,
  type RoutingGroup, type RoutingGroupStrategy,
} from '../../../../shared/routingGroups'

const BLOCKER_ID = 'routing-group-changes'

/** Editor row: a stable key so React keeps focus and drag state while ids are edited. */
interface DraftGroup extends RoutingGroup { key: string }

const toDraft = (group: RoutingGroup, index: number): DraftGroup => ({ ...group, key: `saved-${index}-${group.id}` })
const fromDraft = ({ key: _key, ...group }: DraftGroup): RoutingGroup => group.strategy === 'weighted'
  ? { ...group, weights: group.members.map((_, index) => group.weights?.[index] ?? 1) }
  : { id: group.id, name: group.name, members: group.members, strategy: group.strategy, enabled: group.enabled }
const move = <T,>(items: readonly T[], from: number, to: number): T[] => {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return [...items]
  const without = items.filter((_, index) => index !== from)
  return [...without.slice(0, to), items[from], ...without.slice(to)]
}

export function RoutingGroupsPanel() {
  const { t } = useTranslation()
  const { toast } = useToast()
  const { registerBlocker, unregisterBlocker } = useNavigationStore()
  const [saved, setSaved] = useState<RoutingGroup[]>([])
  const [drafts, setDrafts] = useState<DraftGroup[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [candidates, setCandidates] = useState<{ id: string; name: string; source: string }[]>([])
  const [candidateError, setCandidateError] = useState('')
  const [memberInputs, setMemberInputs] = useState<Record<string, string>>({})
  const [memberErrors, setMemberErrors] = useState<Record<string, string>>({})
  const dragging = useRef<{ group: string; index: number } | null>(null)
  const counter = useRef(0)
  // ?add=<model> comes from the model list's "加入路由组": offer to add it to a group.
  const [params, setParams] = useSearchParams()
  const pendingModel = (params.get('add') || '').trim().slice(0, ROUTING_GROUP_LIMITS.member)
  const dismissPending = () => setParams(current => { const next = new URLSearchParams(current); next.delete('add'); return next }, { replace: true })

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const groups = await window.electronAPI.routingGroups.get()
      setSaved(groups)
      setDrafts(groups.map(toDraft))
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }, [])

  const loadCandidates = useCallback(async () => {
    setCandidateError('')
    // Each source fails on its own: an offline free catalogue must not hide the configured models.
    const [configured, free] = await Promise.allSettled([
      window.electronAPI.proxy.getModels(),
      window.electronAPI.ollama.routingModels(false),
    ])
    const list = [
      ...(configured.status === 'fulfilled' ? configured.value.map(model => ({ id: model.id, name: model.id, source: t('routingGroups.configured') })) : []),
      ...(free.status === 'fulfilled' ? free.value.models.map(model => ({ id: model.id, name: model.name, source: model.id.split('/')[0] })) : []),
    ].filter(model => !isRoutingGroupModel(model.id))
    setCandidates(list.filter((model, index) => list.findIndex(other => other.id === model.id) === index))
    const failures = [configured, free].flatMap(result => result.status === 'rejected' ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : [])
    if (failures.length) setCandidateError(failures.join(' · '))
  }, [t])

  useEffect(() => { void load(); void loadCandidates() }, [load, loadCandidates])

  const groups = useMemo(() => drafts.map(fromDraft), [drafts])
  const dirty = useMemo(() => JSON.stringify(groups) !== JSON.stringify(saved), [groups, saved])
  const validation = useMemo(() => {
    try { validateRoutingGroups(groups); return '' } catch (error) { return error instanceof Error ? error.message : String(error) }
  }, [groups])

  useEffect(() => {
    if (dirty) registerBlocker(BLOCKER_ID, t('proxy.unsavedChangesDescription'))
    else unregisterBlocker(BLOCKER_ID)
    return () => unregisterBlocker(BLOCKER_ID)
  }, [dirty, registerBlocker, unregisterBlocker, t])

  const update = (key: string, change: (group: DraftGroup) => DraftGroup) =>
    setDrafts(current => current.map(group => group.key === key ? change(group) : group))

  const addGroup = (members: string[] = []) => {
    counter.current += 1
    const taken = new Set(drafts.map(group => group.id))
    let index = drafts.length + 1
    while (taken.has(`group-${index}`)) index += 1
    setDrafts(current => [...current, {
      key: `new-${counter.current}`, id: `group-${index}`, name: `${t('routingGroups.newName')} ${index}`,
      members, strategy: 'order', enabled: true,
    }])
  }

  /** Add the model from the link to an existing group, or to a new one; the change is saved with 保存. */
  const addPendingTo = (group?: DraftGroup) => {
    if (!pendingModel) return
    if (!group) addGroup([pendingModel])
    else update(group.key, current => ({ ...current, members: [...current.members, pendingModel], weights: current.weights ? [...current.weights, 1] : undefined }))
    toast({ title: t('routingGroups.pendingAdded', { model: pendingModel, group: group ? group.name || group.id : t('routingGroups.newName') }) })
    dismissPending()
  }

  const addMember = (group: DraftGroup) => {
    const model = (memberInputs[group.key] || '').trim()
    if (!model) return
    const problem = isRoutingGroupModel(model) ? 'routingGroups.noNesting' : group.members.includes(model) ? 'routingGroups.duplicateMember' : ''
    setMemberErrors(current => ({ ...current, [group.key]: problem }))
    if (problem) return
    update(group.key, current => ({ ...current, members: [...current.members, model], weights: current.weights ? [...current.weights, 1] : undefined }))
    setMemberInputs(current => ({ ...current, [group.key]: '' }))
  }

  const moveMember = (group: DraftGroup, from: number, to: number) => update(group.key, current => ({
    ...current, members: move(current.members, from, to), weights: current.weights ? move(current.weights, from, to) : undefined,
  }))

  const removeMember = (group: DraftGroup, index: number) => update(group.key, current => ({
    ...current, members: current.members.filter((_, position) => position !== index),
    weights: current.weights?.filter((_, position) => position !== index),
  }))

  const save = async () => {
    if (validation || saving) return
    setSaving(true)
    setSaveError('')
    try {
      const stored = await window.electronAPI.routingGroups.save(groups)
      setSaved(stored)
      setDrafts(stored.map(toDraft))
      toast({ title: t('routingGroups.saved') })
    } catch (error) {
      // Keep the drafts so nothing typed is lost.
      setSaveError(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '') : String(error))
    } finally {
      setSaving(false)
    }
  }

  const onDrop = (group: DraftGroup, index: number) => (event: DragEvent) => {
    event.preventDefault()
    const from = dragging.current
    dragging.current = null
    if (from && from.group === group.key) moveMember(group, from.index, index)
  }

  return (
    <div className="space-y-4" data-routing-groups-ready={loading ? 'false' : 'true'}>
      <Card>
        <CardHeading icon={GitBranch} title={t('routingGroups.title')} description={t('routingGroups.description')}
          actions={<>
            <Button variant="outline" size="sm" onClick={() => addGroup()} disabled={loading || saving || drafts.length >= ROUTING_GROUP_LIMITS.groups} className="gap-2">
              <Plus className="h-4 w-4" />{t('routingGroups.add')}
            </Button>
            <Button size="sm" onClick={() => void save()} disabled={loading || saving || !dirty || Boolean(validation)} className="gap-2">
              <Save className="h-4 w-4" />{t(saving ? 'routingGroups.saving' : 'routingGroups.save')}
            </Button>
          </>} />
        <CardContent className="space-y-2 text-xs text-muted-foreground">
          <p>{t('routingGroups.affinityHint')}</p>
          {loadError ? <LoadError message={loadError} onRetry={() => void load()} retrying={loading} /> : null}
          {candidateError ? <p role="status" className="break-words text-danger">{t('routingGroups.candidatesFailed')} · {candidateError}</p> : null}
          {dirty && validation ? <p role="alert" data-routing-group-error="validation" className="break-words text-danger">{validation}</p> : null}
          {saveError ? <p role="alert" data-routing-group-error="save" className="break-words text-danger">{t('routingGroups.saveFailed')} · {saveError}</p> : null}
        </CardContent>
      </Card>

      {pendingModel && !loading ? (
        <Card data-routing-group-pending={pendingModel}>
          <CardContent className="space-y-3 p-5">
            <p className="text-sm">{t('routingGroups.pendingTitle')} <code className="break-all font-mono">{pendingModel}</code></p>
            {isRoutingGroupModel(pendingModel) ? <p role="alert" className="text-xs text-danger">{t('routingGroups.noNesting')}</p> : (
              <div className="flex flex-wrap gap-2">
                {drafts.map(group => {
                  const full = group.members.length >= ROUTING_GROUP_LIMITS.members
                  const present = group.members.includes(pendingModel)
                  return <Button key={group.key} size="sm" variant="outline" disabled={saving || full || present} onClick={() => addPendingTo(group)}
                    title={present ? t('routingGroups.duplicateMember') : undefined}>
                    {t('routingGroups.addTo', { group: group.name || group.id })}
                  </Button>
                })}
                <Button size="sm" className="gap-1.5" disabled={saving || drafts.length >= ROUTING_GROUP_LIMITS.groups} onClick={() => addPendingTo()}>
                  <Plus className="h-4 w-4" />{t('routingGroups.addToNew')}
                </Button>
                <Button size="sm" variant="ghost" onClick={dismissPending}>{t('common.cancel')}</Button>
              </div>
            )}
          </CardContent>
        </Card>
      ) : null}

      {!loading && !loadError && drafts.length === 0 ? (
        <Card><CardContent className="space-y-1 p-6 text-center">
          <p className="font-medium">{t('routingGroups.empty')}</p>
          <p className="text-sm text-muted-foreground">{t('routingGroups.emptyHint')}</p>
        </CardContent></Card>
      ) : null}

      <datalist id="routing-group-candidates">
        {candidates.map(model => <option key={model.id} value={model.id}>{model.name === model.id ? model.source : `${model.name} · ${model.source}`}</option>)}
      </datalist>

      {drafts.map(group => {
        const known = new Set(candidates.map(model => model.id))
        return (
          <Card key={group.key} data-routing-group={group.id}>
            <CardContent className="space-y-4 p-5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className="max-w-full break-all font-mono">{GROUP_PREFIX}{group.id || '…'}</Badge>
                <div className="ml-auto flex items-center gap-2">
                  <Label htmlFor={`${group.key}-enabled`} className="text-sm">{t('routingGroups.enabled')}</Label>
                  <Switch id={`${group.key}-enabled`} checked={group.enabled} disabled={saving}
                    onCheckedChange={enabled => update(group.key, current => ({ ...current, enabled }))} />
                  <Button variant="ghost" size="sm" disabled={saving} aria-label={t('routingGroups.deleteGroup', { name: group.name || group.id })}
                    onClick={() => setDrafts(current => current.filter(entry => entry.key !== group.key))}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
              <div className="grid gap-3 md:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor={`${group.key}-id`}>{t('routingGroups.id')}</Label>
                  <Input id={`${group.key}-id`} value={group.id} maxLength={40} disabled={saving} spellCheck={false}
                    onChange={event => update(group.key, current => ({ ...current, id: event.target.value.toLowerCase() }))} />
                  <p className="text-xs text-muted-foreground">{t('routingGroups.idHint')}</p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${group.key}-name`}>{t('routingGroups.name')}</Label>
                  <Input id={`${group.key}-name`} value={group.name} maxLength={ROUTING_GROUP_LIMITS.name} disabled={saving}
                    onChange={event => update(group.key, current => ({ ...current, name: event.target.value }))} />
                </div>
                <div className="space-y-1.5">
                  <Label>{t('routingGroups.strategy')}</Label>
                  <Select value={group.strategy} disabled={saving}
                    onValueChange={value => update(group.key, current => ({ ...current, strategy: value as RoutingGroupStrategy,
                      weights: value === 'weighted' ? current.members.map((_, index) => current.weights?.[index] ?? 1) : undefined }))}>
                    <SelectTrigger aria-label={t('routingGroups.strategy')}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {ROUTING_GROUP_STRATEGIES.map(strategy => <SelectItem key={strategy} value={strategy}>{t(`routingGroups.strategies.${strategy}`)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">{t(`routingGroups.strategyHints.${group.strategy}`)}</p>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <Label>{t('routingGroups.members')}</Label>
                  <span className="text-xs text-muted-foreground">{t('routingGroups.dragHint')}</span>
                </div>
                {group.members.length === 0 ? <p className="text-sm text-danger">{t('routingGroups.noMembers')}</p> : null}
                <ol className="space-y-1.5">
                  {group.members.map((member, index) => (
                    <li key={member} data-member={member} draggable={!saving}
                      onDragStart={event => { dragging.current = { group: group.key, index }; event.dataTransfer.effectAllowed = 'move' }}
                      onDragOver={event => { if (dragging.current?.group === group.key) event.preventDefault() }}
                      onDrop={onDrop(group, index)}
                      className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border bg-muted/25 px-2 py-1.5">
                      <GripVertical className="h-4 w-4 shrink-0 cursor-grab text-muted-foreground" aria-hidden="true" />
                      <span className="w-5 shrink-0 text-xs text-muted-foreground">{index + 1}</span>
                      <span className="min-w-[9rem] flex-1 basis-40 break-all font-mono text-sm">{member}</span>
                      {!known.has(member) && candidates.length ? <Badge variant="outline" className="text-xs">{t('routingGroups.unknownMember')}</Badge> : null}
                      {group.strategy === 'weighted' ? (
                        <Input type="number" min={1} max={ROUTING_GROUP_LIMITS.weight} step={1} className="h-8 w-20"
                          aria-label={t('routingGroups.weight', { model: member })} value={group.weights?.[index] ?? 1} disabled={saving}
                          onChange={event => {
                            const weight = Math.round(Number(event.target.value))
                            update(group.key, current => ({ ...current, weights: current.members.map((_, position) =>
                              position === index ? (Number.isFinite(weight) ? weight : 1) : current.weights?.[position] ?? 1) }))
                          }} />
                      ) : null}
                      <div className="flex shrink-0 items-center">
                        <Button variant="ghost" size="sm" className="h-8 w-8 p-0" disabled={saving || index === 0}
                          aria-label={t('routingGroups.moveUp', { model: member })} onClick={() => moveMember(group, index, index - 1)}>
                          <ArrowUp className="h-4 w-4" />
                        </Button>
                        <Button variant="ghost" size="sm" className="h-8 w-8 p-0" disabled={saving || index === group.members.length - 1}
                          aria-label={t('routingGroups.moveDown', { model: member })} onClick={() => moveMember(group, index, index + 1)}>
                          <ArrowDown className="h-4 w-4" />
                        </Button>
                        <Button variant="ghost" size="sm" className="h-8 w-8 p-0" disabled={saving}
                          aria-label={t('routingGroups.removeMember', { model: member })} onClick={() => removeMember(group, index)}>
                          <X className="h-4 w-4" />
                        </Button>
                      </div>
                    </li>
                  ))}
                </ol>
                <div className="flex flex-wrap gap-2">
                  <Input list="routing-group-candidates" className="min-w-0 flex-1 basis-56" maxLength={ROUTING_GROUP_LIMITS.member}
                    aria-label={t('routingGroups.memberCandidate')} placeholder={t('routingGroups.memberCandidate')} spellCheck={false}
                    value={memberInputs[group.key] || ''} disabled={saving || group.members.length >= ROUTING_GROUP_LIMITS.members}
                    onChange={event => {
                      setMemberInputs(current => ({ ...current, [group.key]: event.target.value }))
                      setMemberErrors(current => ({ ...current, [group.key]: '' }))
                    }}
                    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addMember(group) } }} />
                  <Button variant="outline" size="sm" className="gap-2" disabled={saving || !(memberInputs[group.key] || '').trim()} onClick={() => addMember(group)}>
                    <Plus className="h-4 w-4" />{t('routingGroups.addMember')}
                  </Button>
                </div>
                {memberErrors[group.key] ? <p role="alert" className="text-xs text-danger">{t(memberErrors[group.key])}</p> : null}
              </div>
            </CardContent>
          </Card>
        )
      })}
    </div>
  )
}

export default RoutingGroupsPanel
