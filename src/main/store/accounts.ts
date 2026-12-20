/**
 * Credential Storage Module - Account Management API
 * Provides CRUD operations for accounts
 */

import { storeManager } from './store'
import { Account, AccountStatus, ValidationResult } from './types'
import { validateCredentials } from './validator'

/**
 * The check failed before it could say anything about the credentials: no connection, a timeout, a rate limit
 * or a server error on the provider side.
 */
export function isUnreachableCheck(error: string | undefined): boolean {
  return /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN|EPIPE)\b|\btime(?:d ?| ?)out\b|socket hang up|fetch failed|network error|\b(?:408|429|5\d\d)\b/i.test(error || '')
}

/**
 * Account Manager class
 * Provides all operations related to accounts
 */
export class AccountManager {
  /**
   * Get all accounts
   * @param includeCredentials Whether to include credentials (sensitive data)
   */
  static getAll(includeCredentials: boolean = false): Account[] {
    return storeManager.getAccounts(includeCredentials)
  }

  /**
   * Get account by ID
   * @param id Account ID
   * @param includeCredentials Whether to include credentials
   */
  static getById(id: string, includeCredentials: boolean = false): Account | undefined {
    return storeManager.getAccountById(id, includeCredentials)
  }

  /**
   * Get account list by provider ID
   * @param providerId Provider ID
   * @param includeCredentials Whether to include credentials
   */
  static getByProviderId(providerId: string, includeCredentials: boolean = false): Account[] {
    return storeManager.getAccountsByProviderId(providerId, includeCredentials)
  }

  /**
   * Get all active accounts
   * @param includeCredentials Whether to include credentials
   */
  static getActive(includeCredentials: boolean = false): Account[] {
    return storeManager.getActiveAccounts(includeCredentials)
  }

  /**
   * Create new account
   * @param data Account data
   * @returns Created account
   */
  static create(data: {
    providerId: string
    name: string
    email?: string
    credentials: Record<string, string>
    dailyLimit?: number
  }): Account {
    if (data.dailyLimit !== undefined && (!Number.isInteger(data.dailyLimit) || data.dailyLimit < 0)) throw new Error('Daily limit must be a non-negative integer')
    if (!data.credentials || Object.values(data.credentials).some(value => typeof value !== 'string')) throw new Error('Credentials must be strings')
    // Ensure provider exists before creating account
    storeManager.ensureProviderExists(data.providerId)
    
    const provider = storeManager.getProviderById(data.providerId)
    
    if (!provider) {
      throw new Error(`Provider not found: ${data.providerId}`)
    }
    
    const now = Date.now()
    const account: Account = {
      id: storeManager.generateId(),
      providerId: data.providerId,
      name: data.name,
      email: data.email,
      credentials: data.credentials,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      requestCount: 0,
      todayUsed: 0,
      dailyLimit: data.dailyLimit,
      lastStatusCheck: now,
      lastUsed: now,
    }
    
    storeManager.addAccount(account)
    
    storeManager.addLog('info', `Created account: ${account.name}`, {
      accountId: account.id,
      providerId: account.providerId,
    })
    
    return account
  }

  /**
   * Update account
   * @param id Account ID
   * @param updates Update data
   * @returns Updated account
   */
  static update(
    id: string,
    updates: Partial<Omit<Account, 'id' | 'createdAt'>>
  ): Account | null {
    const existing = storeManager.getAccountById(id)
    
    if (!existing) {
      throw new Error(`Account not found: ${id}`)
    }
    
    if (updates.dailyLimit !== undefined && (!Number.isInteger(updates.dailyLimit) || updates.dailyLimit < 0)) throw new Error('Daily limit must be a non-negative integer')
    const updated = storeManager.updateAccount(id, updates.credentials ? { ...updates, status: 'active', errorMessage: undefined, lastStatusCheck: undefined } : updates)
    
    if (updated) {
      storeManager.addLog('info', `Updated account: ${existing.name}`, {
        accountId: id,
        providerId: existing.providerId,
      })
    }
    
    return updated
  }

  /**
   * Delete account
   * @param id Account ID
   * @returns Whether deletion was successful
   */
  static delete(id: string): boolean {
    const account = storeManager.getAccountById(id)
    
    if (!account) {
      return false
    }
    
    const result = storeManager.deleteAccount(id)
    
    if (result) {
      storeManager.addLog('info', `Deleted account: ${account.name}`, {
        accountId: id,
        providerId: account.providerId,
      })
    }
    
    return result
  }

  /**
   * Update account status
   * @param id Account ID
   * @param status New status
   * @param errorMessage Error message (optional)
   */
  static updateStatus(
    id: string,
    status: AccountStatus,
    errorMessage?: string
  ): Account | null {
    return this.update(id, { status, errorMessage })
  }

  /**
   * Update last used time
   * @param id Account ID
   */
  static touchLastUsed(id: string): void {
    const account = storeManager.getAccountById(id)
    
    if (account) {
      storeManager.updateAccount(id, {
        lastUsed: Date.now(),
      })
    }
  }

  /**
   * Increment request count
   * @param id Account ID
   */
  static incrementRequestCount(id: string): void {
    const account = storeManager.getAccountById(id)
    
    if (account) {
      storeManager.updateAccount(id, {
        requestCount: (account.requestCount || 0) + 1,
        todayUsed: (account.todayUsed || 0) + 1,
        lastUsed: Date.now(),
      })
    }
  }

  /**
   * Reset daily usage count
   * Should be called at midnight
   */
  static resetDailyUsage(): void {
    const accounts = storeManager.getAccounts()
    
    for (const account of accounts) {
      storeManager.updateAccount(account.id, { todayUsed: 0 })
    }
    
    storeManager.addLog('info', 'Reset daily usage count for all accounts')
  }

  /**
   * Validate account credentials
   * @param id Account ID
   * @returns Validation result
   */
  static async validate(id: string): Promise<ValidationResult> {
    const account = storeManager.getAccountById(id, true)
    
    if (!account) {
      return {
        valid: false,
        error: 'Account not found',
        validatedAt: Date.now(),
      }
    }
    
    const provider = storeManager.getProviderById(account.providerId)
    
    if (!provider) {
      return {
        valid: false,
        error: 'Provider not found',
        validatedAt: Date.now(),
      }
    }
    
    const result = await validateCredentials(provider, account.credentials)
    // An account must not leave the rotation because this computer was offline or the provider was busy.
    if (result.inconclusive) return result
    storeManager.updateAccount(id, { lastValidatedAt: result.validatedAt })
    
    if (result.valid) {
      this.updateStatus(id, 'active')
      
      if (result.accountInfo?.email) {
        storeManager.updateAccount(id, { email: result.accountInfo.email })
      }
    } else if (provider.upstreamKind === 'ollama' || !isUnreachableCheck(result.error)) {
      this.updateStatus(id, 'error', result.error)
    }
    // An Ollama node's check asks whether the node can be reached, so there an unreachable node is marked.
    // A check that could not reach the provider says nothing about the credentials: the account keeps its status
    // (the caller still gets the error). Marking it failed took a working account out of rotation until someone
    // checked it again by hand, for example after one check made while offline.

    return result
  }

  /**
   * Batch validate all accounts
   * @returns Validation result mapping
   */
  static async validateAll(): Promise<Map<string, ValidationResult>> {
    const accounts = storeManager.getAccounts(true)
    const results = new Map<string, ValidationResult>()
    
    for (const account of accounts) {
      const result = await this.validate(account.id)
      results.set(account.id, result)
    }
    
    return results
  }

  /**
   * Check if account is available
   * @param id Account ID
   * @returns Whether account is available
   */
  static isAvailable(id: string): boolean {
    const account = storeManager.getAccountById(id)
    
    if (!account || account.status !== 'active') {
      return false
    }
    
    if (account.dailyLimit && account.todayUsed && account.todayUsed >= account.dailyLimit) {
      return false
    }
    
    return true
  }

  /**
   * Get available account list
   * @param providerId Optional, filter by provider
   * @returns Available account list
   */
  static getAvailable(providerId?: string): Account[] {
    let accounts = storeManager.getActiveAccounts()
    
    if (providerId) {
      accounts = accounts.filter((a) => a.providerId === providerId)
    }
    
    return accounts.filter((account) => {
      if (account.status !== 'active') {
        return false
      }
      
      if (account.dailyLimit && account.todayUsed && account.todayUsed >= account.dailyLimit) {
        return false
      }
      
      return true
    })
  }

  /**
   * Select next available account (load balancing)
   * @param providerId Provider ID
   * @param strategy Load balance strategy
   * @returns Selected account or null
   */
  static selectNext(
    providerId: string,
    strategy: 'round-robin' | 'fill-first' = 'round-robin'
  ): Account | null {
    const available = this.getAvailable(providerId)
    
    if (available.length === 0) {
      return null
    }
    
    if (strategy === 'fill-first') {
      return available[0]
    }
    
    const lastUsed = available.reduce((latest, account) => {
      if (!account.lastUsed) return latest
      if (!latest) return account
      return account.lastUsed > (latest.lastUsed || 0) ? account : latest
    }, null as Account | null)
    
    if (!lastUsed) {
      return available[0]
    }
    
    const lastIndex = available.findIndex((a) => a.id === lastUsed.id)
    const nextIndex = (lastIndex + 1) % available.length
    
    return available[nextIndex]
  }

  /**
   * Get account statistics
   */
  static getStatistics(): {
    total: number
    active: number
    inactive: number
    expired: number
    error: number
  } {
    const accounts = storeManager.getAccounts()
    
    return {
      total: accounts.length,
      active: accounts.filter((a) => a.status === 'active').length,
      inactive: accounts.filter((a) => a.status === 'inactive').length,
      expired: accounts.filter((a) => a.status === 'expired').length,
      error: accounts.filter((a) => a.status === 'error').length,
    }
  }
}

export default AccountManager
