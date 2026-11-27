/** Main-process composition for NovaFlow account, authenticated discovery, and scoped relay. */
import { NovaFlowUnauthorizedError, readNovaFlowQuotaDisplay, readNovaFlowWalletQuota, type NovaFlowWalletQuota } from './account-info.ts'
import { accountFailure, type AccountFailure } from './account-errors.ts'
import type { NovaFlowQuotaDisplay } from './quota-display.ts'
import { NovaFlowAuthBroker } from './auth-broker.ts'
import { NovaFlowAuthError } from './auth-protocol.ts'
import type { NewApiTopUpFace, NewApiTopUpInfo, NewApiTopUpOrder, NewApiTopUpState } from './new-api.ts'
import { groupSelection, sameGroupSelection, type GroupSelection } from './group-policy.ts'
import type { NovaFlowAccountSnapshot, NovaFlowAuthBrokerOptions } from './auth-broker.ts'
import { normalizeServerOrigin, type ServerOriginSetting } from './server-origin.ts'
import { NovaFlowCatalogController } from './catalog-controller.ts'
import type { CatalogControllerOptions, DesktopCatalogView } from './catalog-controller.ts'
import { NovaFlowRelayBroker } from './relay-broker.ts'
import type { DesktopRelayResult, RelayAccess } from './relay-broker.ts'
import type { DesktopEndpoint } from './catalog.ts'

/** Safe native account view; no method returning credentials belongs in renderer IPC. */
export interface NovaFlowDesktopSnapshot {
  /** Site sessions share the account's usage; the desktop OAuth protocol also has device meters. */
  readonly accountMode?: 'site-session'
  readonly account: NovaFlowAccountSnapshot
  readonly serverOrigin: string
  readonly catalogStatus: 'unavailable' | 'loading' | 'ready'
  readonly catalog?: DesktopCatalogView
  readonly catalogError?: AccountFailure
  readonly accountRefreshStatus?: 'loading' | 'ready' | 'failed'
  readonly accountRefreshError?: AccountFailure
  readonly wallet?: NovaFlowWalletQuota
  readonly walletStatus?: 'unavailable' | 'loading' | 'ready' | 'failed'
  readonly walletError?: AccountFailure
  /** Time of the last accepted balance response, not the last attempted request. */
  readonly walletUpdatedAt?: number
  /** How the selected site shows quota; absent until its public status has been read. */
  readonly quotaDisplay?: NovaFlowQuotaDisplay
}

/** Native dependencies, supplied only after Electron readiness and the application single-instance lock. */
export interface NovaFlowDesktopOptions extends Omit<NovaFlowAuthBrokerOptions, 'onChange' | 'origin'> {
  /** Selected server origin; the transport and store passed here must read the same setting. */
  readonly server: ServerOriginSetting
  readonly fetch: typeof globalThis.fetch
  readonly maxRequestBytes: number
  readonly accountMode?: 'site-session'
  readonly readCatalog?: CatalogControllerOptions['readCatalog']
  readonly readWalletQuota?: typeof readNovaFlowWalletQuota
  /** Online top-up surface; absent when this account mode cannot pay through the site. */
  readonly topUp?: NewApiTopUpFace
  readonly endpointPath?: (endpoint: DesktopEndpoint) => string
  readonly onChange?: (snapshot: NovaFlowDesktopSnapshot) => void
}

/** Serializable outcome of an explicit group move, separate from subsequent discovery. */
export type GroupSelectionResult = 'selected' | AccountFailure

/**
 * Account state owns relay admission. The desktop shell exposes only safe account methods to its owned UI.
 * The authenticated Host provider alone receives invoke; credentials remain in the native broker.
 */
export class NovaFlowDesktopRuntime {
  private readonly account: NovaFlowAuthBroker
  private readonly catalog: NovaFlowCatalogController
  private readonly relay: NovaFlowRelayBroker
  private accountKey: string | undefined
  private accountEpoch = 0
  private wallet: NovaFlowWalletQuota | undefined
  private walletStatus: NonNullable<NovaFlowDesktopSnapshot['walletStatus']> = 'unavailable'
  private walletError: AccountFailure | undefined
  private walletUpdatedAt: number | undefined
  private quotaDisplay: NovaFlowQuotaDisplay | undefined
  private balanceRequest = new AbortController()
  private generation = 0
  private catalogStatus: NovaFlowDesktopSnapshot['catalogStatus'] = 'unavailable'
  private catalogError: AccountFailure | undefined
  private accountRefreshStatus: NovaFlowDesktopSnapshot['accountRefreshStatus']
  private accountRefreshError: AccountFailure | undefined
  private catalogTask: { generation: number; promise: Promise<void> } | undefined
  private walletTask: { generation: number; promise: Promise<void> } | undefined
  /** One site-settings read per account generation, shared by catalog and wallet refreshes. */
  private quotaTask: { generation: number; promise: Promise<void> } | undefined
  private refreshTask: { epoch: number; promise: Promise<void> } | undefined
  private mutationTail: Promise<void> = Promise.resolve()
  private disposed = false
  private readonly pending = new Set<Promise<void>>()

  constructor(private readonly options: NovaFlowDesktopOptions) {
    const origin = () => options.server.get()
    this.account = new NovaFlowAuthBroker({ ...options, origin, onChange: (snapshot) => { this.accountChanged(snapshot) } })
    const access = () => this.account.getRequestCredentials()
    this.relay = new NovaFlowRelayBroker({ access, origin, fetch: options.fetch, maxRequestBytes: options.maxRequestBytes,
      bindRequestGroup: options.accountMode === 'site-session',
      ...options.endpointPath === undefined ? {} : { endpointPath: options.endpointPath } })
    this.catalog = new NovaFlowCatalogController({ access, origin, fetch: options.fetch, relay: this.relay,
      ...options.readCatalog === undefined ? {} : { readCatalog: options.readCatalog } })
  }

  /** @returns the account/catalog admission revision for the private Host relay. */
  getRelayRevision(): number { return this.generation }

  /**
   * Read the current account bearer for the main-process collect relay only.
   * @returns the native access token; callers must never forward it to a renderer or log it.
   */
  async getCollectAccessToken(): Promise<string> {
    return (await this.account.getRequestCredentials()).accessToken
  }

  /**
   * Read the current account bearer for main-process account API calls such as team management.
   * @returns the native access token; callers must never forward it to a renderer or log it.
   */
  async getAccountAccessToken(): Promise<string> {
    return (await this.account.getRequestCredentials()).accessToken
  }

  /** @returns a fresh safe projection suitable for owned-window IPC. */
  getSnapshot(): NovaFlowDesktopSnapshot {
    const catalog = this.catalog.getSnapshot()
    return structuredClone({
      account: this.account.getSnapshot(), serverOrigin: this.options.server.get(),
      ...this.options.accountMode === undefined ? {} : { accountMode: this.options.accountMode },
      catalogStatus: this.catalogStatus, walletStatus: this.walletStatus,
      ...(this.catalogError === undefined ? {} : { catalogError: this.catalogError }),
      ...(this.accountRefreshStatus === undefined ? {} : { accountRefreshStatus: this.accountRefreshStatus }),
      ...(this.accountRefreshError === undefined ? {} : { accountRefreshError: this.accountRefreshError }),
      ...(this.walletError === undefined ? {} : { walletError: this.walletError }),
      ...(this.walletUpdatedAt === undefined ? {} : { walletUpdatedAt: this.walletUpdatedAt }),
      ...(this.wallet === undefined ? {} : { wallet: this.wallet }),
      ...(this.quotaDisplay === undefined ? {} : { quotaDisplay: this.quotaDisplay }),
      ...(catalog === undefined ? {} : { catalog }),
    })
  }

  /** @returns account state after opening the system-browser authorization page. */
  async startSignIn(): Promise<NovaFlowDesktopSnapshot> {
    await this.account.startSignIn()
    return this.getSnapshot()
  }

  /** @returns account state after cancelling the current browser attempt. */
  async cancelSignIn(): Promise<NovaFlowDesktopSnapshot> {
    await this.account.cancelSignIn()
    return this.getSnapshot()
  }

  /** @returns account state after secure restoration; network failure does not erase saved credentials. */
  async restore(): Promise<NovaFlowDesktopSnapshot> {
    await this.account.restore()
    return this.getSnapshot()
  }

  /** Refresh capabilities explicitly, then discover data; duplicate calls share the same rotation. */
  refreshAccount(): Promise<void> {
    const epoch = this.accountEpoch
    if (this.refreshTask?.epoch === epoch) return this.refreshTask.promise
    const operation = this.mutationTail.then(async () => {
      if (epoch !== this.accountEpoch || this.disposed || this.account.getSnapshot().status !== 'signed-in') return
      this.invalidateReads()
      this.accountRefreshStatus = 'loading'
      this.accountRefreshError = undefined
      this.publish()
      try {
        await this.account.refreshAccount()
        if (!this.accountCurrent(epoch)) return
        this.accountRefreshStatus = 'ready'
        this.publish()
        await this.loadCatalog()
      } catch (error) {
        if (!this.accountCurrent(epoch)) return
        this.accountRefreshStatus = 'failed'
        this.accountRefreshError = accountFailure(error, 'operation_failed')
        this.publish()
      }
    })
    const promise = operation.finally(() => {
      if (this.refreshTask?.promise === promise) this.refreshTask = undefined
    })
    this.refreshTask = { epoch, promise }
    this.mutationTail = promise.then(() => {}, () => {})
    return this.track(promise)
  }

  /**
   * Move this device to another routing, serializing with explicit capability refreshes.
   * @param selection - Concrete group, or `auto` with its order and retry choice, chosen in the account dialog.
   * @returns The safe move outcome, independent of subsequent catalog and balance reads.
   */
  async selectGroup(selection: unknown): Promise<GroupSelectionResult> {
    let target: GroupSelection
    try { target = groupSelection(selection) }
    catch (_error) { throw new NovaFlowAuthError('group_invalid') }
    const epoch = this.accountEpoch
    const operation = this.mutationTail.then(async (): Promise<GroupSelectionResult> => {
      if (epoch !== this.accountEpoch || this.disposed) return 'cancelled'
      const account = this.account.getSnapshot()
      if (account.status !== 'signed-in') return 'session_expired'
      if (sameGroupSelection(account, target)) return 'selected'
      const previousKey = this.accountKey
      this.invalidateReads()
      this.catalogStatus = 'loading'
      this.publish()
      try {
        await this.account.selectGroup(target)
        return this.account.getSnapshot().status === 'signed-in' ? 'selected' : 'cancelled'
      } catch (error) {
        return accountFailure(error, 'operation_failed')
      } finally {
        // A successful move starts discovery via accountChanged; a rejected move reopens the old group.
        if (this.accountKey === previousKey && this.account.getSnapshot().status === 'signed-in') {
          void this.loadCatalog()
        }
      }
    })
    this.mutationTail = operation.then(() => {}, () => {})
    return this.track(operation)
  }

  /** @returns whether remote revocation succeeded, after local relay admission has already stopped. */
  async signOut(): Promise<{ remoteRevoked: boolean }> {
    this.catalog.clear()
    return this.account.signOut()
  }

  /**
   * Select another server while signed out, revoking the old server's saved credentials first.
   * @param value - User-entered server address.
   * @returns The safe projection after the change.
   */
  async setServerOrigin(value: unknown): Promise<NovaFlowDesktopSnapshot> {
    const origin = normalizeServerOrigin(value)
    if (this.account.getSnapshot().status !== 'signed-out') throw new Error('novaflow: sign out before changing the server')
    if (origin !== this.options.server.get()) {
      await this.signOut()
      this.options.server.set(origin)
      this.quotaDisplay = undefined
      this.generation++
    }
    this.publish()
    return this.getSnapshot()
  }

  /** Retry discovery without unnecessarily rotating a valid credential. */
  refreshCatalog(): Promise<void> {
    const epoch = this.accountEpoch
    return this.track(this.mutationTail.then(() => {
      if (epoch !== this.accountEpoch || this.disposed) return
      return this.loadCatalog()
    }))
  }

  private loadCatalog(): Promise<void> {
    if (this.disposed || this.account.getSnapshot().status !== 'signed-in') return Promise.resolve()
    if (this.catalogTask?.generation === this.generation) return this.catalogTask.promise
    this.invalidateReads()
    const generation = this.generation
    this.catalogStatus = 'loading'
    this.publish()
    const promise = this.readCatalog(generation).finally(() => {
      if (this.catalogTask?.promise === promise) this.catalogTask = undefined
    })
    this.catalogTask = { generation, promise }
    return this.track(promise)
  }

  private async readCatalog(generation: number): Promise<void> {
    const signal = this.balanceRequest.signal
    const display = this.readQuotaDisplay(generation, signal)
    const wallet = this.loadWallet()
    try {
      await this.catalog.refresh().catch((error: unknown) => {
        if (!(error instanceof NovaFlowUnauthorizedError) || generation !== this.generation) throw error
        this.account.expireAccessToken()
        return this.catalog.refresh()
      })
      if (generation === this.generation) this.catalogStatus = 'ready'
    } catch (error) {
      if (generation === this.generation) {
        this.catalogStatus = 'unavailable'
        this.catalogError = accountFailure(error, 'catalog_unavailable')
      }
    }
    if (generation === this.generation) this.publish()
    await Promise.all([display, wallet])
    if (generation === this.generation) this.publish()
  }

  /** Re-read only balance and device usage, preserving the last successful data and time on failure. */
  refreshWallet(): Promise<void> {
    if (this.walletTask?.generation === this.generation) return this.walletTask.promise
    const epoch = this.accountEpoch
    return this.track(this.mutationTail.then(() => {
      if (epoch !== this.accountEpoch || this.disposed) return
      return this.loadWallet()
    }))
  }

  /** Read the authenticated site's top-up form (amount shortcuts and payment methods). */
  topUpInfo(): Promise<NewApiTopUpInfo> {
    return this.withTopUp((face, origin, access) => face.info(this.options.fetch, origin, access, this.balanceRequest.signal))
  }

  /** Ask the site what one whole-dollar amount costs after its own price and discounts. */
  quoteTopUp(amount: number): Promise<string> {
    return this.withTopUp((face, origin, access) => face.quote(this.options.fetch, origin, access, amount, this.balanceRequest.signal))
  }

  /** Create one payment order; the shell opens its payment window for the returned form. */
  startTopUp(amount: number, method: string): Promise<NewApiTopUpOrder> {
    return this.withTopUp((face, origin, access) =>
      face.start(this.options.fetch, origin, access, { amount, method }, this.balanceRequest.signal))
  }

  /** Read one order's state from the authenticated top-up history. */
  topUpState(tradeNo: string): Promise<NewApiTopUpState> {
    return this.withTopUp((face, origin, access) => face.state(this.options.fetch, origin, access, tradeNo, this.balanceRequest.signal))
  }

  private async withTopUp<T>(run: (face: NewApiTopUpFace, origin: string, access: RelayAccess) => Promise<T>): Promise<T> {
    const face = this.options.topUp
    if (face === undefined || this.disposed || this.account.getSnapshot().status !== 'signed-in') {
      throw new NovaFlowAuthError('invalid_response')
    }
    return run(face, this.options.server.get(), await this.account.getRequestCredentials())
  }

  private loadWallet(): Promise<void> {
    if (this.disposed || this.account.getSnapshot().status !== 'signed-in') return Promise.resolve()
    if (this.walletTask?.generation === this.generation) return this.walletTask.promise
    const generation = this.generation
    const signal = this.balanceRequest.signal
    this.walletStatus = 'loading'
    this.walletError = undefined
    this.publish()
    const promise = this.readWallet(generation, signal).finally(() => {
      if (this.walletTask?.promise === promise) this.walletTask = undefined
    })
    this.walletTask = { generation, promise }
    return this.track(promise)
  }

  private async readWallet(generation: number, signal: AbortSignal): Promise<void> {
    // Re-read the site's display settings with every balance refresh: an operator can switch the
    // currency or unit while a user stays signed in, and the wallet must follow that change. The
    // settings read publishes on its own, so a slow status endpoint never delays the balance.
    void this.readQuotaDisplay(generation, signal)
    try {
      let access = await this.account.getRequestCredentials()
      let wallet: NovaFlowWalletQuota
      const readWallet = this.options.readWalletQuota ?? readNovaFlowWalletQuota
      try { wallet = await readWallet(this.options.fetch, this.options.server.get(), access, signal) }
      catch (error) {
        if (!(error instanceof NovaFlowUnauthorizedError) || generation !== this.generation || signal.aborted) throw error
        this.account.expireAccessToken()
        access = await this.account.getRequestCredentials()
        wallet = await readWallet(this.options.fetch, this.options.server.get(), access, signal)
      }
      if (generation === this.generation && !signal.aborted) {
        this.wallet = wallet
        this.walletUpdatedAt = (this.options.now ?? Date.now)()
        this.walletStatus = 'ready'
        this.publish()
      }
    } catch (error) {
      if (generation === this.generation && !signal.aborted) {
        this.walletStatus = 'failed'
        this.walletError = accountFailure(error, 'wallet_unavailable')
        this.publish()
      }
    }
  }

  /**
   * Invoke from the trusted Host model provider, never renderer IPC.
   * @param endpoint - Exact catalog-authorized protocol.
   * @param payload - Adapter JSON request.
   * @param signal - Turn cancellation.
   * @param expectedRevision - Revision captured by the Host adapter; stale requests are refused.
   * @returns An unbuffered response with its original group.
   */
  async invoke(endpoint: DesktopEndpoint, payload: unknown, signal?: AbortSignal, expectedRevision?: number): Promise<DesktopRelayResult> {
    if (expectedRevision !== undefined && expectedRevision !== this.generation) throw new Error('novaflow: stale model selection')
    const generation = this.generation
    const result = await this.relay.invoke(endpoint, payload, signal)
    if (generation === this.generation && result.response.status === 401) {
      this.account.expireAccessToken()
      this.invalidateReads()
      void this.refreshCatalog()
    }
    return result
  }

  /** Wait for native account and data operations to stop, retaining encrypted login for next launch. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.invalidateReads()
    this.quotaDisplay = undefined
    await this.account.dispose()
    while (this.pending.size) await Promise.all([...this.pending])
  }

  private readQuotaDisplay(generation: number, signal: AbortSignal): Promise<void> {
    if (this.quotaTask?.generation === generation) return this.quotaTask.promise
    const promise = this.fetchQuotaDisplay(generation, signal).finally(() => {
      if (this.quotaTask?.promise === promise) this.quotaTask = undefined
    })
    this.quotaTask = { generation, promise }
    return this.track(promise)
  }

  private async fetchQuotaDisplay(generation: number, signal: AbortSignal): Promise<void> {
    try {
      const display = await readNovaFlowQuotaDisplay(this.options.fetch, this.options.server.get(), signal)
      if (generation !== this.generation || signal.aborted) return
      this.quotaDisplay = display
      this.publish()
    } catch (_displayError) { /* Cosmetic settings do not change quota or account authorization. */ }
  }

  private invalidateReads(): void {
    this.generation++
    this.balanceRequest.abort()
    this.balanceRequest = new AbortController()
    this.catalog.clear()
    this.catalogStatus = 'unavailable'
    this.catalogError = undefined
    this.walletStatus = this.walletError !== undefined ? 'failed' : this.wallet === undefined ? 'unavailable' : 'ready'
  }

  private accountChanged(snapshot: NovaFlowAccountSnapshot): void {
    // The automatic order decides the catalog; the retry choice rides along so every routing change rereads.
    const key = snapshot.status === 'signed-in'
      ? JSON.stringify([snapshot.profile.id, snapshot.group, snapshot.autoGroups, snapshot.crossGroupRetry]) : undefined
    if (key === undefined || key !== this.accountKey) {
      this.accountEpoch++
      this.invalidateReads()
      this.wallet = undefined
      this.walletUpdatedAt = undefined
      this.walletError = undefined
      this.walletStatus = 'unavailable'
      this.accountRefreshStatus = undefined
      this.accountRefreshError = undefined
      this.accountKey = key
      if (key !== undefined && !this.disposed) void this.loadCatalog()
    }
    this.publish()
  }

  private accountCurrent(epoch: number): boolean { return epoch === this.accountEpoch && !this.disposed }

  private track<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.then(() => {}, () => {})
    this.pending.add(settled)
    void settled.then(() => { this.pending.delete(settled) })
    return operation
  }

  private publish(): void {
    if (this.disposed) return
    try { this.options.onChange?.(this.getSnapshot()) }
    catch (_observerError) { /* UI observer failures cannot interrupt native account state. */ }
  }
}
