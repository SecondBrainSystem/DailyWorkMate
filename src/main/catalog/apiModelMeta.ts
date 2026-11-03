import type { Provider } from '../store/types.ts'
import { apiCatalogIds, apiModelMeta, isFreeApiModel } from '../providers/apiProviders.ts'
import { modelsDevCatalog, type ModelMeta } from './modelsDev.ts'

/**
 * models.dev metadata for API providers' models, applied at request and listing time (WP19).
 * Nothing here is written to the store: every call reads the catalogue as it is now, and a
 * catalogue that has not loaded yet just means "unknown".
 */

const lookup = (modelId: string, catalogIds?: readonly string[]) => modelsDevCatalog.lookup(modelId, catalogIds)

/** The model's metadata on this provider, or undefined (not an API provider, no catalogue, not listed). */
export function lookupApiModelMeta(provider: Provider, model: string): ModelMeta | undefined {
  return apiModelMeta(provider, model, lookup)
}

/** The model's known output limit on this provider. */
export function apiOutputLimit(provider: Provider, model: string): number | undefined {
  return lookupApiModelMeta(provider, model)?.outputLimit
}

/** Whether this provider serves the model for free (`:free`, `apiFreeModels`, or models.dev at 0). */
export function isFreeOnProvider(provider: Provider, model: string): boolean {
  return isFreeApiModel(provider, model, lookupApiModelMeta(provider, model))
}

const usesCatalog = (providers: readonly Provider[]) => providers.some(provider => provider.enabled && apiCatalogIds(provider))

/**
 * Before a model listing: when an enabled API provider can use the catalogue, read its disk cache
 * (asynchronously, once; never throws) so the listing sees it, then start a refresh in the background.
 * The refresh is not awaited: the catalogue skips the download while its copy is under 24 hours old
 * and for 60 seconds after a failure, and a failure is only logged (the catalogue logs it itself).
 */
export async function prepareModelsDev(providers: readonly Provider[]): Promise<void> {
  if (!usesCatalog(providers)) return
  await modelsDevCatalog.load()
  modelsDevCatalog.refresh()
    .catch(error => console.warn('[models.dev] Catalog refresh failed:', error instanceof Error ? error.message : error))
}
