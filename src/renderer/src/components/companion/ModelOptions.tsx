import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { groupModels, useModelOwners } from '@/lib/modelCatalog'

/**
 * The `<option>`s of a model select, in groups as the model pages show them: each provider, model mappings, routing
 * groups, OpenCode Free and Kilo Free. A chosen model that is no longer listed stays selectable on top.
 */
export function ModelOptions({ models, current }: { models: readonly string[]; current?: string }) {
  const { t } = useTranslation()
  const owners = useModelOwners(state => state.owners)
  const groups = useMemo(() => groupModels(models, owners, { groups: t('ollama.routing.groupsLabel'), mappings: t('models.modelMapping'), other: t('companion.work.appModels') }), [models, owners, t])
  return <>
    {current && !models.includes(current) && <option value={current}>{current}</option>}
    {groups.map(group => <optgroup key={group.key || 'other'} label={group.label}>{group.models.map(id => <option key={id} value={id}>{id}</option>)}</optgroup>)}
  </>
}
