import { installFileActions } from './file-actions.ts'
import { NovaFlowDesktopRuntime, type NovaFlowDesktopSnapshot } from './novaflow/runtime.ts'
import { NewApiSessionTransport, newApiSessionEndpoint, parseNewApiRefreshRecord, readNewApiCatalog, readNewApiWallet, type NewApiTopUpOrder } from './novaflow/new-api.ts'
import { openNewApiLoginWindow } from './novaflow/new-api-login.ts'
import { SafeStorageRefreshStore } from './novaflow/secure-storage.ts'
import { startNovaFlowLoopbackRelay } from './novaflow/loopback-relay.ts'
import type { NovaFlowLoopbackRelay } from './novaflow/loopback-relay.ts'
import { novaFlowAccountCopy } from './novaflow/locale.ts'
import { NOVAFLOW_ACCESS_MODE } from './novaflow/server-default.ts'
import { novaFlowDataFile, pinNovaFlowKeychainIdentity, resolveNovaFlowDataDirectories } from './brand-compat.ts'
import { ServerOriginSetting } from './novaflow/server-origin.ts'
import { ModelCapacitySettings, type ModelCapacityOverride } from './novaflow/model-capacity.ts'
import { desktopDeviceName } from './novaflow/device-name.ts'
import { checkNovaFlowRelease, fetchNovaFlowReleaseNotes, ReleaseNoticeState } from './novaflow/release-check.ts'
import type { NovaFlowHostConfiguration } from '@deepseek-ai/dsh-desktop-host/novaflow'
import { formatQuota } from './novaflow/quota-display.ts'
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'
import { DesktopAccountScopes, desktopAccountIdentity, desktopAccountKey } from './account-scopes.ts'
import { readNovaFlowBundledPlugins } from './novaflow/bundled-plugins.ts'
import { DesktopAccountSwitch } from './account-switch.ts'
import {
  inviteTeamMember, readTeamOrderState, readTeamSummary, readTeamTopUpInfo,
  setTeamMemberLimit, startTeamPlan, startTeamTopup, type TeamOrderState,
} from './novaflow/team.ts'
/** Electron shell: desktop project ownership, custom protocol, windows, and lifecycle. */

import { existsSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  powerMonitor,
  nativeImage,
  nativeTheme,
  net,
  protocol,
  session,
  shell,
  safeStorage,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from 'electron'
import { resolveDesktopPaths } from './paths.ts'
import { DesktopProjectManager } from './project-manager.ts'
import { DesktopHostFatalError, DesktopHostProcess, DesktopHostUncleanExitError } from './host-process.ts'
import { installDesktopDirectoryPicker } from './directory-picker.ts'
import { installMicrophonePermissions } from './microphone-permissions.ts'
import { DesktopBackendController } from './backend-controller.ts'
import { DESKTOP_IPC, SCHEME, assertDesktopSender, type DesktopUpdateState } from './ipc.ts'
import { readDeviceInfo } from './device-info.ts'
import { desktopUpdateReadyConfirmation, formatDesktopMessage, resolveDesktopLocale, resolveDesktopStartupLocale } from './locale.ts'
import { claimDesktopSingleInstance } from './single-instance.ts'
import { desktopUpdateDelivery } from './update-platform.ts'
import { DesktopUpdateCoordinator } from './update-coordinator.ts'
import { DesktopCommandManager } from './command-management.ts'
import { serveWebDocument, authenticateWebHost, forwardWebRequest } from './web-document.ts'
import { DesktopFatalRecovery } from './fatal-recovery.ts'
import { pruneCrashReports, RendererConsoleTail, writeCrashReport, type CrashReportSource } from './crash-report.ts'
import { connectDesktopWelcome, type DesktopWelcomeBackend } from './welcome-backend.ts'
import { DesktopUpdateJournal } from './update-journal.ts'
import { DesktopUpdatePreparationError } from './update-error.ts'
import { DesktopUpdateSchedule, resolveDesktopUpdateScheduleConfig } from './update-schedule.ts'
import { desktopUpdateErrorSummary, presentDesktopUpdate } from './update-presentation.ts'
import { desktopErrorState } from './startup-error.ts'
import { readDesktopLoginShellEnvironment, resolveDesktopLoginShellConfig } from './login-shell-environment.ts'
import { desktopClientVersion } from './client-metadata.ts'
import { DesktopUpdateDialog, type UpdateDialogOptions } from './update-dialog.ts'
import { DesktopQuotaDialog } from './quota-dialog.ts'
import { DesktopTopUpDialog, paymentDocument } from './topup-dialog.ts'
import { quoteNewApiTopUp, readNewApiTopUpInfo, readNewApiTopUpState, startNewApiTopUp } from './novaflow/new-api.ts'
import type { NovaFlowQuotaDisplay } from './novaflow/quota-display.ts'
import { DesktopBrowserGuests } from './browser-guests.ts'
import { installDesktopShortcuts } from './keyboard.ts'
import { DesktopUpdateOverlays, shadeCaptionColor } from './update-overlay.ts'
import { DesktopQuitConfirmation } from './quit-confirmation.ts'
import { DesktopTray } from './tray.ts'
import { DesktopBackgroundNotice } from './background-notice.ts'
import { statusNotifierHostRegistered } from './status-notifier.ts'

let focusPrimaryWindow = (): void => {}

/**
 * Take a window out of the minimized state before showing it.
 * @param window - Window to bring back.
 */
function unminimize(window: BrowserWindow): void {
  if (process.platform !== 'linux') {
    if (window.isMinimized()) window.restore()
    return
  }
  // Wayland compositors do not tell a client that its window was minimized, so isMinimized() stays
  // false, and they let it neither unminimize nor raise itself. Remapping a window that is not in
  // front brings it back on Wayland and X11 alike.
  if (!window.isFocused()) window.hide()
}

let stopForRecovery = async (): Promise<void> => {}
let shuttingDown = false
/**
 * Set by quit entries that must not ask: crash recovery exit and restart, and the
 * development restart command. The installer handoff has its own before-quit branch.
 */
let skipQuitConfirmation = false
let windowsLanguage: string | undefined
/**
 * Whether the backend has reached ready: false until the first ready, back to
 * false when a restart returns it to starting, frozen during shutdown so a
 * failure while tearing down a ready backend still reads as `running`.
 */
let backendReady = false
/** Error-level console output of the primary window, attached to crash reports. */
const rendererConsole = new RendererConsoleTail()

// Packaged NovaFlow builds use a separate data home from the upstream CLI.
let restoreProductName = () => {}
if (app.isPackaged) {
  const data = resolveNovaFlowDataDirectories(app.getPath('home'), app.getPath('appData'))
  process.env.DSH_HOME ??= data.home
  if (existsSync(data.userData)) app.setPath('userData', data.userData)
  if (process.platform === 'darwin') restoreProductName = pinNovaFlowKeychainIdentity(app, data.userData)
}

// Platform-conventional logs directory (macOS ~/Library/Logs/<name>, otherwise under userData);
// set before ready so the first fatal report already resolves under it.
app.setAppLogsPath()

/**
 * Read one field of the packaged application manifest.
 * @param name - Manifest field written by the packaging configuration.
 * @returns The field value; development runs and unreadable manifests have none.
 */
function packagedManifestField(name: string): unknown {
  if (!app.isPackaged) return undefined
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8'))
    return typeof manifest === 'object' && manifest !== null ? Reflect.get(manifest, name) : undefined
  } catch (_manifestError) {
    return undefined
  }
}

function currentDesktopLocale(): ReturnType<typeof resolveDesktopLocale> {
  return resolveDesktopLocale(windowsLanguage ?? app.getLocale())
}
/** Quit without the task confirmation; the caller has already decided the application must stop. */
function quitWithoutConfirmation(): void {
  skipQuitConfirmation = true
  app.quit()
}
const recovery = new DesktopFatalRecovery({
  messages: () => currentDesktopLocale().messages,
  show: options => dialog.showMessageBox(options),
  stop: () => { shuttingDown = true; return stopForRecovery() },
  disablePlugins: async () => {
    const manager = new DesktopProjectManager(resolveDesktopPaths(), runtimeResources())
    const backupPath = await manager.disableAllPlugins()
    console.info('Desktop profile recovery completed:', { profilePatchBackup: backupPath ?? null, homePatch: 'unchanged' })
  },
  exit: () => { quitWithoutConfirmation() },
  restart: () => { app.relaunch(); quitWithoutConfirmation() },
  writeReport: (error, source) => persistCrashReport(error, source),
})

function persistCrashReport(error: unknown, source: CrashReportSource): Promise<string | undefined> {
  return writeCrashReport(app.getPath('logs'), {
    source,
    phase: backendReady ? 'running' : 'startup',
    error,
    ...(error instanceof DesktopHostFatalError && error.diagnostic !== undefined ? { hostDiagnostic: error.diagnostic } : {}),
    rendererConsole: rendererConsole.snapshot(),
    app: {
      name: app.name, version: app.getVersion(), platform: process.platform, arch: process.arch,
      electron: process.versions.electron, node: process.versions.node, locale: currentDesktopLocale().id,
    },
    time: new Date(),
  })
}

function reportFatal(error: unknown, source: CrashReportSource): void {
  console.error(error)
  if (shuttingDown) {
    // No dialog during shutdown, but the report still records what failed on the way out.
    void persistCrashReport(error, source)
    return
  }
  void recovery.report(error, source).catch((failure: unknown) => { console.error(failure); app.exit(1) })
}

protocol.registerSchemesAsPrivileged([{
  scheme: SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
    codeCache: true,
  },
}])

interface RuntimeResources {
  readonly nodeBin: string
  readonly node: string
  readonly pnpm: string
  readonly dsh: string
}

function runtimeResources(): RuntimeResources {
  const development = !app.isPackaged
  const node = process.execPath
  const nodeBin = development ? join(app.getAppPath(), 'scripts', 'node-bin') : join(process.resourcesPath, 'runtime', 'bin')
  const pnpm = (development ? process.env.DSH_DESKTOP_PNPM_ENTRY : undefined)
    ?? (development ? join(app.getAppPath(), 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
      : join(process.resourcesPath, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'))
  const dsh = (development ? process.env.DSH_DESKTOP_DSH_DIR : undefined)
    ?? (development ? join(app.getAppPath(), '.desktop-build', 'development', 'project') : join(app.getAppPath(), 'dsh'))
  return { node, nodeBin, pnpm, dsh }
}

function developmentPrimaryRuntime(): string {
  const directory = process.env.DSH_DESKTOP_PRIMARY_RUNTIME_DIR
  if (directory === undefined || directory === '') {
    throw new Error('dsh desktop: DSH_DESKTOP_PRIMARY_RUNTIME_DIR is required for an unpackaged launch')
  }
  return directory
}

function developmentHostInspectPort(enabled: boolean): number | undefined {
  const configured = process.env.DSH_DESKTOP_HOST_INSPECT_PORT
  if (!enabled || configured === undefined || configured === '') return undefined
  const port = Number(configured)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('dsh desktop: DSH_DESKTOP_HOST_INSPECT_PORT must be an integer from 1 through 65535')
  }
  return port
}

/**
 * Opaque chrome fallback matching the built-in sidebar palette (the resolved
 * `--dsw-static-neutral-bluish-900` / `-50` tokens). An approximation for
 * custom themes: Windows and Linux swap in the renderer's measured palette over the
 * windowsAppearance IPC, and macOS shows it only while minimized or hidden.
 * @returns the sidebar fill hex for the active system color scheme.
 */
function chromeFallbackFill(): string {
  return nativeTheme.shouldUseDarkColors ? '#1b1b1c' : '#f9fafb'
}

/**
 * Windows and Linux replace the native frame and menu bar with the application's own caption row:
 * Electron draws the window controls over it and the page draws the Application and Edit menus.
 * @returns whether the primary window uses the in-page caption.
 */
function usesCaptionOverlay(): boolean {
  return process.platform === 'win32' || process.platform === 'linux'
}

/**
 * Rounded application icon used by the About dialog and Linux window icons.
 * @returns the packaged copy, or the source bitmap in development.
 */
function applicationIconPath(): string {
  return app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(app.getAppPath(), 'resources', 'icon-windows.png')
}

function createWindow(preload: string, show = false, primary = false, partition?: string): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 520,
    minHeight: 600,
    show,
    ...(usesCaptionOverlay() && primary ? {
      titleBarStyle: 'hidden' as const,
      titleBarOverlay: { height: WINDOWS_TITLEBAR_HEIGHT, color: chromeFallbackFill(),
        symbolColor: nativeTheme.shouldUseDarkColors ? '#f9fafb' : '#0f1115' },
    } : {}),
    // A Linux window that no installed desktop entry matches (an AppImage) otherwise shows a generic icon.
    ...(process.platform === 'linux' ? { icon: applicationIconPath() } : {}),
    // hiddenInset places traffic lights inside the sidebar; sidebar vibrancy
    // needs a transparent window background to show through the page.
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hiddenInset' as const,
      trafficLightPosition: { x: 16, y: 18 },
      vibrancy: 'sidebar' as const,
      // 'active' keeps the vibrancy material stable when the window blurs;
      // 'followWindow' washes the sidebar out behind an unfocused window.
      visualEffectState: 'active' as const,
      backgroundColor: '#00000000',
    } : {}),
    webPreferences: {
      ...partition === undefined ? {} : { partition },
      preload,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: primary,
      devTools: true,
    },
  })
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (['http:', 'https:'].includes(new URL(url).protocol)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.platform === 'darwin' || usesCaptionOverlay()) {
    // Fullscreen hides native window controls; overlays drop their caption clearance.
    const sendFullscreen = (): void => {
      if (!window.isDestroyed()) window.webContents.send(DESKTOP_IPC.windowFullscreen, window.isFullScreen())
    }
    window.on('enter-full-screen', sendFullscreen)
    window.on('leave-full-screen', sendFullscreen)
    // Reloads and navigations re-register the preload listener; resend the
    // current state so a fullscreen reload does not fall back to windowed CSS.
    window.webContents.on('did-finish-load', sendFullscreen)
  }
  if (process.platform === 'darwin') {
    // Deminiaturize reattaches the NSVisualEffectView material late
    // (electron/electron#25368), so a transparent window shows the desktop
    // through the sidebar until then. Paint an opaque base while minimized or
    // hidden so the deminiaturize animation and the reattachment gap show a
    // solid fill; restoring flips back, and the null -> 'sidebar' transition
    // forces the material to reattach.
    const applyBackdrop = (): void => {
      if (window.isDestroyed()) return
      if (window.isMinimized() || !window.isVisible()) {
        window.setVibrancy(null)
        window.setBackgroundColor(chromeFallbackFill())
      } else {
        window.setVibrancy('sidebar')
        window.setBackgroundColor('#00000000')
      }
    }
    window.on('minimize', applyBackdrop)
    window.on('hide', applyBackdrop)
    window.on('restore', applyBackdrop)
    window.on('show', applyBackdrop)
  }
  window.webContents.on('context-menu', (_event, { isEditable, selectionText, editFlags }) => {
    const items: MenuItemConstructorOptions[] = []
    if (isEditable) {
      items.push(
        { role: 'undo', enabled: editFlags.canUndo },
        { role: 'redo', enabled: editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: editFlags.canCut },
        { role: 'copy', enabled: editFlags.canCopy },
        { role: 'paste', enabled: editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: editFlags.canSelectAll },
      )
    } else if (selectionText.length > 0) {
      items.push({ role: 'copy', enabled: editFlags.canCopy })
    }
    // Empty accelerators suppress Electron's default shortcut labels for native roles.
    if (items.length > 0) {
      const messages = currentDesktopLocale().messages
      Menu.buildFromTemplate(items.map(item => ({
        ...item,
        ...(process.platform !== 'darwin' && item.role !== undefined && item.role in messages
          ? { label: messages[item.role as keyof typeof messages] } : {}),
        accelerator: '',
      }))).popup({ window })
    }
  })
  window.webContents.on('will-navigate', (event, url) => {
    const destination = new URL(url)
    const current = new URL(window.webContents.getURL())
    if (destination.protocol !== `${SCHEME}:`
      && !(destination.protocol === 'http:' && destination.origin === current.origin)) {
      event.preventDefault()
      if (['http:', 'https:'].includes(destination.protocol)) void shell.openExternal(url)
    }
  })
  return window
}

async function main(): Promise<void> {
  // Electron captures its macOS Keychain service before ready; product UI keeps its normal name.
  restoreProductName()
  void pruneCrashReports(app.getPath('logs'))
  const journalDirectory = process.env.DSH_DESKTOP_UPDATE_JOURNAL_DIR
  const updateJournal = journalDirectory === undefined ? undefined : new DesktopUpdateJournal(journalDirectory, app.getVersion())
  const resources = runtimeResources()
  let paths = resolveDesktopPaths()
  const baseHome = dirname(dirname(paths.profile))
  const scopes = new DesktopAccountScopes({ home: baseHome, userData: app.getPath('userData'), documents: app.getPath('documents'),
    bundledPlugins: readNovaFlowBundledPlugins(resources.dsh) })
  let accountScope = scopes.resolve(null)
  let accountAdmission = false
  let accountSwitching = false
  const accountLifecycle: { select?: () => void; controller?: DesktopAccountSwitch } = {}
  let lastAuthenticatedProfile: string | undefined
  const development = !app.isPackaged
  const primaryRuntime = development
    ? developmentPrimaryRuntime()
    : join(process.resourcesPath, 'runtime', 'primary-runtime')
  let manager = new DesktopProjectManager(paths, resources)
  // Dock and Finder launches inherit only launchd's environment; every Host shares one login-shell read.
  const loginShellRead = new AbortController()
  // The probe runs in its own process group, which outlives Desktop unless the read is aborted.
  app.on('will-quit', () => { loginShellRead.abort() })
  const loginShell = readDesktopLoginShellEnvironment(process.env, resolveDesktopLoginShellConfig(process.env), {
    signal: loginShellRead.signal,
  }).then((result) => {
    for (const failure of result.failures) console.warn(`desktop login shell: ${failure.shell} failed (${failure.reason})`)
    return result.environment
  })
  let hostEnvironment: NodeJS.ProcessEnv = process.env
  const prepareHostEnvironment = async (): Promise<void> => { hostEnvironment = await loginShell }
  let quitting = false
  let startup: Promise<void> | undefined
  let workspaceRecovery: Promise<void> | undefined
  let mainWindow: BrowserWindow | undefined
  let enteredWorkspace = false
  // NSIS passes --updated when it launches the application after installation.
  let raiseAfterUpdate = process.platform === 'win32' && process.argv.includes('--updated')
  let shellInstallerOwnsQuit = false
  let requireCleanStop = false
  let updateStoppedHost = false
  let updateStopFailure: DesktopHostUncleanExitError | undefined
  let updateState: DesktopUpdateState = { phase: 'idle' }
  const systemLanguages = app.getPreferredSystemLanguages()
  let locale = resolveDesktopStartupLocale(null, systemLanguages)
  windowsLanguage = locale.id
  let tray: DesktopTray | undefined
  /**
   * The operating system is ending the session: the quit skips its confirmation. Windows sets it
   * on the definitive session-end message. macOS sets it on the power-off notification, which
   * another application can still cancel, so the next focus or show of the main window clears it.
   */
  let sessionEnding = false
  const isQuitting = (): boolean => quitting
  const currentMainWindow = (): BrowserWindow | undefined => mainWindow
  const ordinaryDialogs = new Set<AbortController>()
  let caption: { readonly color: string; readonly symbolColor: string } | undefined
  // Linux draws the update overlay inside the window, beneath the native caption buttons, so the
  // buttons take the backdrop's shade themselves; Windows covers them with the overlay window.
  const paintCaption = (window: BrowserWindow): void => {
    if (window !== mainWindow || window.isDestroyed() || caption === undefined) return
    window.setTitleBarOverlay(process.platform === 'linux' && updateOverlays.input(window).blocked
      ? { color: shadeCaptionColor(caption.color), symbolColor: shadeCaptionColor(caption.symbolColor) }
      : caption)
  }
  const updateOverlays = new DesktopUpdateOverlays(paintCaption)
  const updateDialog = new DesktopUpdateDialog(fileURLToPath(new URL('./preload-update-dialog.cjs', import.meta.url)), () => locale, updateOverlays)
  const quotaDialog = new DesktopQuotaDialog(fileURLToPath(new URL('./preload-quota-dialog.cjs', import.meta.url)), () => locale, updateOverlays)
  /** Currency prefix and rate note for the top-up dialog, following the site's display settings. */
  const quotaPresentation = (): { prefix: string; exchangeHint: string } => {
    const display: NovaFlowQuotaDisplay | undefined = novaflow.getSnapshot().quotaDisplay
    const copy = novaFlowAccountCopy(currentDesktopLocale().id)
    if (display === undefined) return { prefix: '¥', exchangeHint: '' }
    const prefix = display.type === 'CUSTOM' ? `${display.symbol} ` : display.type === 'CNY' ? '¥' : display.type === 'USD' ? '$' : ''
    const exchangeHint = display.type === 'CNY'
      ? copy.topupExchangeHint.replace('{rate}', String(display.rate)) : ''
    return { prefix, exchangeHint }
  }
  const openTopUp = (): void => {
    const parent = currentMainWindow()
    if (parent === undefined || parent.isDestroyed()) return
    void topUpDialog.show(parent).catch((_error: unknown) => {
      // A failed configuration read leaves the dialog closed; the account page still opens the web console.
    })
  }
  const topUpDialog = new DesktopTopUpDialog(
    fileURLToPath(new URL('./preload-topup-dialog.cjs', import.meta.url)), updateOverlays, {
      info: () => novaflow.topUpInfo(),
      quote: amount => novaflow.quoteTopUp(amount),
      start: (amount, method) => novaflow.startTopUp(amount, method),
      state: tradeNo => novaflow.topUpState(tradeNo),
      balance: () => {
        // formatQuota already renders the site currency; prefixing it again doubles the symbol.
        const snapshot = novaflow.getSnapshot()
        const value = snapshot.wallet === undefined ? '' : snapshot.wallet.remaining
        return value === '' ? '—' : formatQuota(value, snapshot.quotaDisplay, currentDesktopLocale().id)
      },
      refreshWallet: () => novaflow.refreshWallet(),
      copy: () => novaFlowAccountCopy(currentDesktopLocale().id),
      moneyPrefix: () => quotaPresentation().prefix,
      exchangeHint: () => quotaPresentation().exchangeHint,
    })
  const ordinaryMessageBox = async (options: UpdateDialogOptions): Promise<Electron.MessageBoxReturnValue> => {
    const controller = new AbortController()
    ordinaryDialogs.add(controller)
    try {
      const parent = mainWindow
      if (parent === undefined) return { response: options.cancelId ?? 0, checkboxChecked: false }
      return await updateDialog.show(parent, { ...options, signal: controller.signal })
    }
    finally { ordinaryDialogs.delete(controller) }
  }
  // Builds the platform cannot replace in place only announce the latest public release and open its page.
  const releaseNotice = ReleaseNoticeState.load(novaFlowDataFile(app.getPath('userData'), 'release.json'))
  let releaseCheck: Promise<void> | undefined
  let releaseCheckTimer: ReturnType<typeof setTimeout> | undefined
  const checkForRelease = (manual: boolean): Promise<void> => {
    releaseCheck ??= (async () => {
      try {
        const result = await checkNovaFlowRelease(app.getVersion(), (input, init) => net.fetch(input, init), AbortSignal.timeout(15_000))
        const detail = formatDesktopMessage(locale.messages.updateCurrentDetail, { version: app.getVersion() })
        if (result.status === 'current') {
          if (manual) await ordinaryMessageBox({ type: 'info', title: locale.messages.updateCheckTitle, message: locale.messages.updateCurrent, detail })
          return
        }
        if (!manual && releaseNotice.dismissed === result.version) return
        const choice = await ordinaryMessageBox({ title: locale.messages.updateCheckTitle,
          message: formatDesktopMessage(locale.messages.updateAvailable, { version: result.version }), detail,
          releaseNotes: result.notes, buttons: [locale.messages.updateOpenDownloadPage], cancelId: 1 })
        if (choice.response === 0) await shell.openExternal(result.url)
        else if (!manual) releaseNotice.dismiss(result.version)
      } catch (error) {
        console.error(error)
        if (manual) {
          await ordinaryMessageBox({ type: 'error', title: locale.messages.updateCheckFailedTitle, message: locale.messages.updateCheckNetworkFailed })
        }
      }
    })().finally(() => { releaseCheck = undefined })
    return releaseCheck
  }
  // Copy comes from the same locale as the update prompts so the dialog
  // chrome and its content never mix languages.
  const showAbout = async (): Promise<void> => {
    await ordinaryMessageBox({ type: 'info', title: locale.messages.aboutMenu, message: locale.messages.aboutProduct,
      detail: formatDesktopMessage(locale.messages.aboutVersion, { version: app.getVersion() }),
      buttons: [locale.messages.updateAcknowledge], cancelId: 0 })
  }
  const commandManager = new DesktopCommandManager({
    resources: process.resourcesPath,
    isPackaged: app.isPackaged,
    isInstalledLocation: () => process.platform !== 'darwin' || app.isInApplicationsFolder(),
    isInstalling: () => updateState.phase === 'installing',
    isQuitting,
    messages: () => currentDesktopLocale().messages,
    show: ordinaryMessageBox,
  })
  const appPreload = fileURLToPath(new URL('./preload-app.cjs', import.meta.url))
  const applicationUrl = `${SCHEME}://app/`
  let hostUrl: string | undefined
  let hostCookie: string | undefined
  const browserGuests = new DesktopBrowserGuests(() => hostUrl)
  let injections: readonly unknown[] = []
  let settingsBackend: DesktopWelcomeBackend | undefined
  const assertProductSender = (event: IpcMainInvokeEvent): BrowserWindow => {
    assertDesktopSender(event, ['app'])
    if (mainWindow === undefined || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
      || event.senderFrame === null || event.senderFrame !== mainWindow.webContents.mainFrame) {
      throw new Error('dsh desktop: rejected IPC from an unowned renderer')
    }
    return mainWindow
  }
  installFileActions(assertProductSender, () => hostUrl)
  let navigation: { window: BrowserWindow; url: string; promise: Promise<void> } | undefined
  const navigateMain = (url: string): Promise<void> => {
    const window = mainWindow
    if (quitting || window === undefined || window.isDestroyed()) return Promise.resolve()
    if (navigation?.window === window && navigation.url === url) return navigation.promise
    const next = { window, url, promise: Promise.resolve() }
    next.promise = window.loadURL(url).catch((error: unknown) => {
      if (quitting || shuttingDown || window.isDestroyed() || navigation !== next
        || (error instanceof Error && 'code' in error && error.code === 'ERR_ABORTED')) return
      navigation = undefined
      throw error
    })
    navigation = next
    return next.promise
  }
  let novaflowHost: DesktopHostProcess | undefined
  // The relay starts before the account restores, so every published configuration has it.
  const nativeConfiguration = (): NovaFlowHostConfiguration => {
    const snapshot = novaflow.getSnapshot()
    const own = modelCapacity.get(snapshot.serverOrigin)
    const models = snapshot.catalogStatus === 'ready' ? snapshot.catalog?.models ?? [] : []
    return { type: 'novaflow-config', accessMode: NOVAFLOW_ACCESS_MODE, autoSelectModel: snapshot.accountMode === 'site-session', baseURL: novaflowRelay.baseURL,
      localCapability: novaflowRelay.localCapability, revision: novaflow.getRelayRevision(),
      models: models.map((model) => {
        const capacity = own.get(model.id)
        return capacity === undefined ? model : {
          ...model,
          ...capacity.contextWindow === undefined ? {} : { userContextWindow: capacity.contextWindow },
          ...capacity.maxOutputTokens === undefined ? {} : { userMaxOutputTokens: capacity.maxOutputTokens },
        }
      }) }
  }
  const server = ServerOriginSetting.load(novaFlowDataFile(app.getPath('userData'), 'server.json'))
  let modelCapacity = ModelCapacitySettings.load(novaFlowDataFile(app.getPath('userData'), 'model-capacity.json'))
  // The composer's model selector changes a model's capacities through the Host; they apply on this server only.
  const saveModelCapacity = async (model: string, capacity: ModelCapacityOverride): Promise<void> => {
    if (!accountAdmission) throw new Error('NovaFlow account is unavailable')
    const snapshot = novaflow.getSnapshot()
    if (snapshot.catalogStatus !== 'ready' || snapshot.catalog?.models.some(entry => entry.id === model) !== true) {
      throw new Error('novaflow: unknown model')
    }
    await modelCapacity.set(snapshot.serverOrigin, model, capacity)
    novaflowHost?.publishNovaFlow(nativeConfiguration())
  }
  // The browser callback finishes sign-in; bring the window back so the user does not have to switch apps.
  let lastAccountStatus: NovaFlowDesktopSnapshot['account']['status'] | undefined
  const ownership: { read: boolean; failure: unknown } = { read: false, failure: undefined }
  const newApi = new NewApiSessionTransport(() => server.get())
  const novaflow = new NovaFlowDesktopRuntime({
    server,
    transport: newApi,
    store: new SafeStorageRefreshStore(join(app.getPath('userData'), 'new-api-account'), safeStorage, () => server.get(), process.platform, parseNewApiRefreshRecord),
    accountMode: 'site-session',
    onStoredIdentity: async (profile) => {
      try {
        if (profile !== null) await scopes.claimLegacy({ origin: server.get(), userId: profile.id })
        ownership.read = true
      } catch (error) { ownership.failure = error; throw error }
    },
    interactiveSignIn: async (origin, signal) => {
      const cookie = await openNewApiLoginWindow(origin, signal, { parent: mainWindow,
        title: novaFlowAccountCopy(currentDesktopLocale().id).title, timeoutMs: 300_000 })
      return newApi.exchangeBrowserSession(cookie, signal, origin)
    },
    readCatalog: (origin, access, signal) => readNewApiCatalog(globalThis.fetch, origin, access, signal,
      { contextWindow: 65536, maxOutputTokens: 8192 }),
    readWalletQuota: readNewApiWallet,
    topUp: { info: readNewApiTopUpInfo, quote: quoteNewApiTopUp, start: startNewApiTopUp, state: readNewApiTopUpState },
    endpointPath: newApiSessionEndpoint,
    fetch: globalThis.fetch, maxRequestBytes: 20 * 1024 * 1024,
    deviceName: desktopDeviceName(hostname(), process.platform, process.arch),
    openExternal: url => shell.openExternal(url),
    onChange(snapshot) {
      if (accountLifecycle.select !== undefined
        && (desktopAccountKey(desktopAccountIdentity(snapshot)) !== accountScope.key || accountSwitching)) {
        accountLifecycle.select()
        return
      }
      if (!accountAdmission) return
      novaflowHost?.publishNovaFlow(nativeConfiguration())
      const finishedBrowserStep = lastAccountStatus === 'signing-in' && snapshot.account.status !== 'signing-in'
      lastAccountStatus = snapshot.account.status
      if (!mainWindow || mainWindow.isDestroyed()) return
      mainWindow.webContents.send('novaflow:changed', snapshot)
      if (finishedBrowserStep) {
        unminimize(mainWindow)
        mainWindow.show()
        if (process.platform === 'darwin') app.focus({ steal: true })
        mainWindow.focus()
      }
    },
  })
  // One warning per burst: a failed turn can produce several rejected requests, and a repeated native
  // dialog is worse than the delay before the user recharges.
  let quotaNoticeShownAt = 0
  const notifyAccountQuotaExhausted = (): void => {
    const at = Date.now()
    if (at - quotaNoticeShownAt < 30_000) return
    quotaNoticeShownAt = at
    const parent = currentMainWindow()
    if (parent === undefined || parent.isDestroyed()) return
    const copy = novaFlowAccountCopy(currentDesktopLocale().id)
    const snapshot = novaflow.getSnapshot()
    const balanceValue = snapshot.wallet === undefined
      ? ''
      : formatQuota(snapshot.wallet.remaining, snapshot.quotaDisplay, currentDesktopLocale().id)
    void quotaDialog.show(parent, {
      title: copy.quotaTitle, message: copy.quotaMessage, detail: copy.quotaDetail,
      balanceLabel: copy.quotaBalance, balanceValue,
      buttons: [copy.quotaRecharge, copy.quotaLater], cancelId: 1,
    }).then((response) => {
      if (response === 0) openTopUp()
    }).catch((_dialogError: unknown) => {
      // A dismissed or unavailable dialog must not fail the request that already reported its quota error.
    })
  }
  const createRelay = (): Promise<NovaFlowLoopbackRelay> => startNovaFlowLoopbackRelay({ runtime: novaflow,
    admit: () => accountAdmission && desktopAccountKey(desktopAccountIdentity(novaflow.getSnapshot())) === accountScope.key,
    onAccountQuotaExhausted: notifyAccountQuotaExhausted,
    maxRequestBytes: 20 * 1024 * 1024, maxConcurrentRequests: 16, requestTimeoutMs: 30_000,
    // The Host forwards subscription requests through this relay; the account bearer stays in this process.
    collect: {
      origin: () => process.env.NOVAFLOW_COLLECT_ORIGIN ?? 'https://collect.lanjiaotrade.com',
      access: () => novaflow.getCollectAccessToken(),
    } })
  let novaflowRelay = await createRelay()
  try {
    await novaflow.restore()
    if (ownership.failure !== undefined) throw ownership.failure instanceof Error
      ? ownership.failure : new Error(novaFlowAccountCopy(locale.id).secureStorage, { cause: ownership.failure })
    if (!ownership.read) throw new Error(novaFlowAccountCopy(locale.id).secureStorage)
    await scopes.sealLegacy()
    accountScope = scopes.resolve(desktopAccountIdentity(novaflow.getSnapshot()))
    lastAuthenticatedProfile = scopes.legacyOwner === null ? undefined : resolveDesktopPaths(baseHome).profile
    await scopes.prepare(accountScope, lastAuthenticatedProfile)
    paths = resolveDesktopPaths(accountScope.home)
    manager = new DesktopProjectManager(paths, resources)
    modelCapacity = ModelCapacitySettings.load(accountScope.legacy
      ? novaFlowDataFile(app.getPath('userData'), 'model-capacity.json') : join(accountScope.home, 'model-capacity.json'))
    if (accountScope.authenticated) lastAuthenticatedProfile = paths.profile
  } catch (error) { await novaflowRelay.close(); await novaflow.dispose(); throw error }
  accountAdmission = true
  const closeNovaFlow = async (): Promise<void> => {
    accountAdmission = false
    await accountLifecycle.controller?.close()
    await novaflowRelay.close()
    await novaflow.dispose()
  }
  ipcMain.handle('novaflow:state', (event) => { assertProductSender(event); return novaflow.getSnapshot() })
  const confirmAccountExit = async (): Promise<boolean> => {
    const inspection = await backend.host?.inspectQuit().catch((_inspectionError: unknown) => undefined)
    if (backend.host === undefined || (inspection !== undefined && !inspection.activeTasks && !inspection.scheduledTasks)) return true
    const copy = novaFlowAccountCopy(locale.id)
    const choice = await ordinaryMessageBox({ type: 'warning', title: copy.switchTitle, message: copy.switchMessage,
      buttons: [copy.switchCancel, copy.switchContinue], cancelId: 0, defaultId: 0 })
    return choice.response === 1
  }
  ipcMain.handle('novaflow:start', async (event) => {
    assertProductSender(event)
    if (!await confirmAccountExit()) return novaflow.getSnapshot()
    assertProductSender(event)
    return novaflow.startSignIn()
  })
  ipcMain.handle('novaflow:cancel', (event) => {
    assertProductSender(event)
    return novaflow.cancelSignIn()
  })
  ipcMain.handle('novaflow:sign-out', async (event) => {
    assertProductSender(event)
    if (!await confirmAccountExit()) return { cancelled: true, remoteRevoked: false }
    assertProductSender(event)
    return novaflow.signOut()
  })
  ipcMain.handle('novaflow:set-server', async (event, origin: unknown) => {
    assertProductSender(event)
    if (!await confirmAccountExit()) return novaflow.getSnapshot()
    assertProductSender(event)
    return novaflow.setServerOrigin(origin)
  })
  ipcMain.handle('novaflow:open-page', (event, page: unknown) => {
    assertProductSender(event)
    const paths = { wallet: '/wallet', usage: '/usage-logs', devices: '/security' } as const
    if (page !== 'wallet' && page !== 'usage' && page !== 'devices') throw new Error('novaflow: invalid account page')
    return shell.openExternal(`${server.get()}${paths[page]}`)
  })
  ipcMain.handle('novaflow:open-topup', (event) => {
    assertProductSender(event)
    openTopUp()
  })
  ipcMain.handle('novaflow:refresh', (event) => {
    assertProductSender(event)
    return novaflow.refreshAccount()
  })
  ipcMain.handle('novaflow:refresh-catalog', (event) => {
    assertProductSender(event)
    return novaflow.refreshCatalog()
  })
  ipcMain.handle('novaflow:restore', (event) => {
    assertProductSender(event)
    return novaflow.restore()
  })
  ipcMain.handle('novaflow:refresh-wallet', (event) => {
    assertProductSender(event)
    return novaflow.refreshWallet()
  })
  ipcMain.handle('novaflow:select-group', (event, selection: unknown) => {
    assertProductSender(event)
    return novaflow.selectGroup(selection)
  })
  const teamOrder = (value: Record<string, unknown>): NewApiTopUpOrder => {
    const data = typeof value.data === 'object' && value.data !== null ? value.data as Record<string, unknown> : {}
    const fields: Record<string, string> = {}
    for (const [key, field] of Object.entries(data)) {
      if (typeof field === 'string' && field.length <= 2048 && !/[\u0000-\u001f\u007f]/u.test(field)) fields[key] = field
    }
    const payUrl = typeof value.url === 'string' ? value.url : ''
    if (fields.out_trade_no === undefined || !payUrl.startsWith('https://')) throw new Error('novaflow: invalid team order')
    return { tradeNo: fields.out_trade_no, payUrl, fields }
  }
  const payTeamOrder = async (order: NewApiTopUpOrder, title: string): Promise<TeamOrderState | 'cancelled'> => {
    const parent = currentMainWindow()
    const window = new BrowserWindow({
      width: 430, height: 660, title, autoHideMenuBar: true,
      ...(parent === undefined ? {} : { parent }),
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
    })
    window.setMenu(null)
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:/u.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(paymentDocument(order, title))}`).catch((_loadError: unknown) => {
      if (!window.isDestroyed()) window.destroy()
      throw _loadError
    })
    const accessToken = await novaflow.getAccountAccessToken()
    const access = { accessToken }
    const origin = server.get()
    return await new Promise((resolve) => {
      let settled = false
      const finish = (result: TeamOrderState | 'cancelled'): void => {
        if (settled) return
        settled = true
        clearInterval(timer)
        clearTimeout(timeout)
        if (!window.isDestroyed()) window.destroy()
        resolve(result)
      }
      const timer = setInterval(() => {
        void readTeamOrderState(origin, access, order.tradeNo, AbortSignal.timeout(15_000)).then((state) => {
          if (state === 'paid' || state === 'failed') finish(state)
        }).catch((_pollError: unknown) => { /* A transient read failure keeps polling. */ })
      }, 2_000)
      const timeout = setTimeout(() => { finish('cancelled') }, 10 * 60 * 1000)
      window.on('closed', () => { finish('cancelled') })
    })
  }
  ipcMain.handle('novaflow:team-read', async (event) => {
    assertProductSender(event)
    const accessToken = await novaflow.getAccountAccessToken()
    return readTeamSummary(server.get(), { accessToken }, AbortSignal.timeout(15_000))
  })
  ipcMain.handle('novaflow:team-topup-info', async (event) => {
    assertProductSender(event)
    const accessToken = await novaflow.getAccountAccessToken()
    try {
      return await readTeamTopUpInfo(server.get(), { accessToken }, AbortSignal.timeout(15_000))
    } catch (_infoError) {
      return { packages: [], payMethods: [] }
    }
  })
  ipcMain.handle('novaflow:team-invite', async (event, email: unknown) => {
    assertProductSender(event)
    if (typeof email !== 'string' || email.trim() === '') throw new Error('novaflow: invalid team invite email')
    const accessToken = await novaflow.getAccountAccessToken()
    return inviteTeamMember(server.get(), { accessToken }, email.trim(), AbortSignal.timeout(15_000))
  })
  ipcMain.handle('novaflow:team-set-limit', async (event, userId: unknown, limit: unknown) => {
    assertProductSender(event)
    const id = Number(userId)
    const limitPoints = limit === null ? null : Number(limit)
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('novaflow: invalid team member')
    if (limitPoints !== null && (!Number.isSafeInteger(limitPoints) || limitPoints < 0)) throw new Error('novaflow: invalid team limit')
    const accessToken = await novaflow.getAccountAccessToken()
    return setTeamMemberLimit(server.get(), { accessToken }, id, limitPoints, AbortSignal.timeout(15_000))
  })
  ipcMain.handle('novaflow:team-plan', async (event) => {
    assertProductSender(event)
    const accessToken = await novaflow.getAccountAccessToken()
    const copy = novaFlowAccountCopy(locale.id)
    const value = await startTeamPlan(server.get(), { accessToken }, 'alipay', AbortSignal.timeout(15_000))
    return payTeamOrder(teamOrder(value), copy.topupTitle)
  })
  ipcMain.handle('novaflow:team-topup', async (event, amount: unknown) => {
    assertProductSender(event)
    const points = Number(amount)
    if (!Number.isSafeInteger(points) || points < 1) throw new Error('novaflow: invalid team top-up amount')
    const accessToken = await novaflow.getAccountAccessToken()
    const copy = novaFlowAccountCopy(locale.id)
    const value = await startTeamTopup(server.get(), { accessToken }, points, 'alipay', AbortSignal.timeout(15_000))
    return payTeamOrder(teamOrder(value), copy.topupTitle)
  })
  const backend = new DesktopBackendController((onFailure) => {
    const hostInspectPort = developmentHostInspectPort(development)
    const host = new DesktopHostProcess(resources.node, resources.dsh, paths.profile,
      hostInspectPort, { ...hostEnvironment, DSH_HOME: accountScope.home, DSH_NOVAFLOW_SCOPE_PATCH: accountScope.patchFile,
        ...(accountScope.agentsHome === undefined ? {} : { DSH_AGENTS_HOME: accountScope.agentsHome }),
        NOVAFLOW_ACCOUNT_BASE: server.get(),
        DSH_CLIENT_VERSION: desktopClientVersion(), DSH_NOVAFLOW_DESKTOP: '1', DSH_TELEMETRY_DISABLED: '1' }, onFailure,
      primaryRuntime,
      resources, nativeConfiguration(), saveModelCapacity)
    novaflowHost = host
    return {
      start: async () => {
        const ready = await host.start()
        hostCookie = await authenticateWebHost(ready.url)
        hostUrl = ready.url
        if (ready.injections === undefined) throw new Error('Desktop Host did not provide boot injections')
        injections = ready.injections
        // The local settings reader supplies the locale bootstrap; no account request occurs here.
        settingsBackend = await connectDesktopWelcome(ready.url, (input, init) => net.fetch(input, init))
      },
      stop: async () => {
        try { await host.stop(requireCleanStop || accountSwitching) }
        catch (error) {
          if (accountSwitching || !requireCleanStop || !(error instanceof DesktopHostUncleanExitError)) throw error
          // Backend cleanup succeeded; installation still rejects the unsuccessful task teardown.
          updateStopFailure = error
        }
      },
      updateTasks: (action: 'inspect' | 'lock' | 'unlock') => host.updateTasks(action),
      inspectQuit: () => host.inspectQuit(),
    }
  }, (state) => {
    if (state.phase === 'error') reportFatal(state.failure, 'host')
    else if (!shuttingDown) backendReady = state.phase === 'ready'
  })

  const updateErrors = new WeakMap<DesktopUpdateState, Promise<void>>()
  const showUpdateFailure = (state: DesktopUpdateState): Promise<void> => {
    if (state.phase !== 'error') return Promise.resolve()
    let shown = updateErrors.get(state)
    if (shown === undefined) {
      shown = ordinaryMessageBox({ type: 'error', title: locale.messages.updateFailedTitle,
        message: desktopUpdateErrorSummary(state, locale.messages),
        technicalDetails: state.technicalDetails ?? state.message ?? '' }).then(() => {})
      updateErrors.set(state, shown)
    }
    return shown
  }
  const publishUpdate = (state: DesktopUpdateState): DesktopUpdateState => {
    updateJournal?.state(state)
    updateState = state
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send(DESKTOP_IPC.updatesPresentation, presentDesktopUpdate(state))
    }
    if (state.phase === 'error' && state.failedOperation !== 'check') {
      const restoreHost = state.failedOperation === 'install' && updateStoppedHost && !quitting
      shellInstallerOwnsQuit = false
      updateStoppedHost = false
      if (restoreHost) {
        // Only confirmed process exit permits replacement before another installation confirmation.
        const hostReady = backend.start(prepareHostEnvironment)
        startup = hostReady
        const recovery = hostReady.then(async () => {
          if (quitting) return
          // A replacement Host can have a new port, cookie, or boot injections even at the same URL.
          navigation = undefined
          await navigateMain(applicationUrl)
          if (backend.host !== undefined) updateJournal?.action('workspace-ready')
        })
        workspaceRecovery = recovery
        void recovery.catch((error: unknown) => { reportFatal(error, 'main') }).finally(() => {
          if (startup === hostReady) startup = undefined
          if (workspaceRecovery === recovery) workspaceRecovery = undefined
        })
      }
      void showUpdateFailure(state).catch((error: unknown) => { console.error(error) })
    }
    return state
  }

  stopForRecovery = async () => { await closeNovaFlow(); await backend.close() }

  const reconcileBackend = (): Promise<void> => {
    if (startup !== undefined) return startup
    const operation = (async () => {
      await navigateMain(applicationUrl)
      await backend.start(async () => {
        await Promise.all([manager.applyRelease(), prepareHostEnvironment()])
      })
      if (backend.host !== undefined && !accountSwitching) await openInitialWindow()
      if (backend.host !== undefined) updateJournal?.action('workspace-ready')
      // Builds without in-app installation announce a newer release once per launch; in-app builds rely on the
      // scheduled checks and the sidebar indicator. Development builds carry the upstream version.
      if (backend.host !== undefined && !development && !quitting && !inAppUpdates) {
        releaseCheckTimer = setTimeout(() => { releaseCheckTimer = undefined; void checkForRelease(false) }, 15_000)
        releaseCheckTimer.unref()
      }
      // The existing Web document resumes through the boot IPC response.
    })().catch((error: unknown) => {
      updateJournal?.action('workspace-failed')
      reportFatal(error, 'main')
      throw error
    }).finally(() => { if (startup === operation) startup = undefined })
    startup = operation
    return operation
  }

  // The packaged manifest marks a Developer-ID-signed macOS build; Windows and AppImage install in-app regardless.
  const updateDelivery = desktopUpdateDelivery(process.platform, process.env, packagedManifestField('novaflowUpdateMode'))
  const inAppUpdates = updateDelivery === 'install' && app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml'))
  // Every check, download and installation is offered to the user; nothing updates without their confirmation.
  const openUpdates = (manual: boolean): Promise<void> => inAppUpdates ? openUpdatePrompt(manual) : checkForRelease(manual)
  const updates = new DesktopUpdateCoordinator(
    publishUpdate,
    async () => {
      await commandManager.idle()
      await workspaceRecovery
      await startup?.catch(() => undefined)
      const host = backend.host
      if (host === undefined) throw new DesktopUpdatePreparationError('tasks-unavailable', locale.messages.updateTasksUnavailable)
      const active = await host.updateTasks('inspect')
      const ready = desktopUpdateReadyConfirmation(locale.messages, updates.state.version ?? '', process.platform)
      const confirmation: Electron.MessageBoxOptions = {
        type: active ? 'warning' : 'info', title: locale.messages.updateTitle,
        message: active ? locale.messages.updateActiveTasks : ready.message,
        detail: active ? locale.messages.updateActiveTasksDetail : ready.detail,
        buttons: active ? [locale.messages.updateStopTasks, locale.messages.updateLater] : [locale.messages.installAndRestart],
        defaultId: 1, cancelId: 1,
      }
      const parent = mainWindow
      if (parent === undefined) return false
      const result = await updateDialog.show(parent, confirmation)
      if (result.response !== 0) return false
      if (backend.host !== host) throw new DesktopUpdatePreparationError('tasks-unavailable', locale.messages.updateTasksUnavailable)
      try {
        const stillActive = await host.updateTasks('lock')
        if (stillActive && !active) throw new DesktopUpdatePreparationError('tasks-changed', locale.messages.updateTasksChanged)
        requireCleanStop = true
        updateStopFailure = undefined
        await backend.stop()
        updateStoppedHost = true
        // The backend's async cleanup callback can assign this after the reset above.
        const stopFailure = updateStopFailure as DesktopHostUncleanExitError | undefined
        if (stopFailure !== undefined) throw new DesktopUpdatePreparationError('stop-failed', locale.messages.updateStopFailed, stopFailure.message)
        updateJournal?.action('install-confirmed')
        shellInstallerOwnsQuit = true
      } catch (error) {
        if (!updateStoppedHost) await host.updateTasks('unlock').catch((unlockError: unknown) => { console.error(unlockError) })
        throw error
      } finally {
        requireCleanStop = false
      }
      return true
    },
    undefined,
    () => inAppUpdates,
  )

  const updateSchedule = new DesktopUpdateSchedule(updates, resolveDesktopUpdateScheduleConfig(process.env))

  const downloadUpdate = async (version: string): Promise<DesktopUpdateState> => {
    updateJournal?.action('download-requested')
    const state = await updates.download(version)
    if (state.phase !== 'ready' || quitting) return state
    // Only a completed user-driven download opens this prompt; cancelling installation does not reopen it.
    // A confirmation on a hidden window would go unseen, so it waits for the next show.
    await windowShown()
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- A quit can begin while the show is awaited.
    if (quitting) return state
    return updates.install(version)
  }
  const windowShown = (): Promise<void> => new Promise((resolve) => {
    const window = mainWindow
    if (window === undefined || window.isDestroyed() || window.isVisible()) { resolve(); return }
    window.once('show', () => { resolve() })
    window.once('closed', () => { resolve() })
  })

  const handleAccountRequest = (key: string | null) => (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    // Shell-owned documents live in the application bundle and never pass through the Host.
    if (url.hostname === 'shell') return serveWebDocument(request, join(app.getAppPath(), 'renderer'))
    if (url.hostname === 'app') {
      if (key !== accountScope.key || !accountAdmission) return Promise.resolve(new Response(null, { status: 503 }))
      if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname.startsWith('/assets/')
        || ['/favicon.svg', '/manifest.webmanifest'].includes(url.pathname)) {
        return serveWebDocument(request, join(resources.dsh, 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist'))
      }
      if (backend.host === undefined || hostUrl === undefined || hostCookie === undefined) {
        return Promise.resolve(new Response(null, { status: 503 }))
      }
      return forwardWebRequest(request, hostUrl, hostCookie)
    }
    return Promise.resolve(new Response(null, { status: 404 }))
  }
  protocol.handle(SCHEME, handleAccountRequest(scopes.legacyOwner))
  const configuredPartitions = new Set<string>()
  const configureAccountSession = (): void => {
    const partition = accountScope.partition
    const key = accountScope.key
    if (configuredPartitions.has(key)) return
    const targetSession = partition === undefined ? session.defaultSession : session.fromPartition(partition)
    if (partition !== undefined) targetSession.protocol.handle(SCHEME, handleAccountRequest(key))
    installMicrophonePermissions(targetSession, () => key === accountScope.key && accountAdmission ? mainWindow?.webContents : undefined)
    targetSession.webRequest.onBeforeSendHeaders({ urls: ['ws://127.0.0.1/*', 'wss://127.0.0.1/*'] }, (details, callback) => {
      if (key !== accountScope.key || !accountAdmission) { callback({ cancel: true }); return }
      if (hostUrl === undefined || hostCookie === undefined || details.webContentsId !== mainWindow?.webContents.id) {
        callback({}); return
      }
      const target = new URL(hostUrl)
      const requested = new URL(details.url)
      if (requested.host !== target.host || requested.protocol !== (target.protocol === 'https:' ? 'wss:' : 'ws:')) { callback({}); return }
      const headers = Object.fromEntries(Object.entries(details.requestHeaders).map(([name, value]) => [name.toLowerCase(), value]))
      if (headers.origin !== 'dsh-app://app') { callback({ cancel: true }); return }
      callback({ requestHeaders: { ...headers, origin: target.origin, cookie: hostCookie,
        'sec-fetch-site': 'same-origin' } })
    })
    configuredPartitions.add(key)
  }

  installDesktopDirectoryPicker(() => mainWindow)
  const shortcuts = installDesktopShortcuts(() => mainWindow, app.getPath('userData'),
    process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux', () => { refreshApplicationMenu() }, window => updateOverlays.input(window))
  app.on('will-quit', () => { shortcuts.dispose() })

  ipcMain.handle(DESKTOP_IPC.boot, async (event) => {
    assertProductSender(event)
    await startup
    assertProductSender(event)
    if (backend.host === undefined || hostUrl === undefined) throw new Error('Desktop Host is unavailable')
    return { injections, streamBaseUrl: new URL(hostUrl).origin }
  })

  ipcMain.handle(DESKTOP_IPC.bootFailed, (event, message: unknown) => {
    assertDesktopSender(event, ['app'])
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('dsh desktop: rejected startup failure from a non-primary frame')
    }
    if (typeof message !== 'string') throw new Error('dsh desktop: startup failure must be text')
    reportFatal(new Error(message), 'web-boot')
  })

  ipcMain.handle(DESKTOP_IPC.browserAcquire, (event, workspace: unknown) => {
    assertProductSender(event)
    return browserGuests.acquire(event.sender, workspace)
  })
  ipcMain.handle(DESKTOP_IPC.browserRelease, (event, lease: unknown) => {
    assertProductSender(event)
    return browserGuests.release(event.sender, lease)
  })

  // Only the main window may synchronize its palette with the native material.
  ipcMain.on(DESKTOP_IPC.nativeThemeSet, (event, source: unknown) => {
    if (mainWindow === undefined || event.sender !== mainWindow.webContents) return
    if (source === 'light' || source === 'dark' || source === 'system') nativeTheme.themeSource = source
  })
  ipcMain.handle(DESKTOP_IPC.localeBootstrap, async (event) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow.webContents.mainFrame
      || new URL(event.senderFrame.url).origin !== new URL(applicationUrl).origin) {
      throw new Error('desktop locale: rejected locale request from an unowned frame')
    }
    await startup
    if (settingsBackend === undefined) throw new Error('desktop locale: backend unavailable')
    return { languages: systemLanguages, preference: await settingsBackend.readLocalePreference() }
  })
  ipcMain.on(DESKTOP_IPC.localeChanged, (event, next: unknown) => {
    const window = mainWindow
    if (window === undefined || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame
      || typeof next !== 'string') return
    const current = resolveDesktopStartupLocale(next, systemLanguages)
    if (current.id === locale.id) return
    locale = current
    windowsLanguage = locale.id
    refreshApplicationMenu()
  })
  ipcMain.handle(DESKTOP_IPC.updatesStatus, (event) => {
    assertProductSender(event)
    return presentDesktopUpdate(updates.state)
  })
  ipcMain.handle(DESKTOP_IPC.deviceInfo, (event) => {
    assertProductSender(event)
    return readDeviceInfo()
  })
  ipcMain.handle(DESKTOP_IPC.onboardingApiKey, (event) => {
    assertProductSender(event)
    // Model access comes from the NovaFlow account, never a pasted provider key.
    return false
  })
  ipcMain.on(DESKTOP_IPC.onboardingActive, (event, active: unknown) => {
    const window = mainWindow
    if (window === undefined || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame
      || !event.senderFrame.url.startsWith(`${SCHEME}://app/`) || typeof active !== 'boolean') return
    window.setMinimumSize(active ? 960 : 520, 600)
    if (active) {
      const { width, height } = window.getBounds()
      if (width < 960) window.setSize(960, height)
    }
  })
  ipcMain.handle(DESKTOP_IPC.updatesOpen, async (event) => {
    assertProductSender(event)
    await openUpdatePrompt()
  })

  let promptOperation: Promise<void> | undefined
  const openUpdatePrompt = (manual = false): Promise<void> => {
    let failedOperation: 'check' | 'download' | 'install' = 'check'
    promptOperation ??= Promise.resolve().then(async () => {
      if (manual) updateJournal?.action('check-requested')
      let controller: AbortController | undefined
      let progress: Promise<unknown> | undefined
      try {
        let state = updates.state
        if (manual || state.phase === 'idle' || (state.phase === 'error' && state.failedOperation === 'check')) {
          controller = new AbortController()
          ordinaryDialogs.add(controller)
          const parent = mainWindow
          progress = parent === undefined ? Promise.resolve() : updateDialog.show(parent, { type: 'info', title: locale.messages.updateCheckTitle,
            message: locale.messages.updateChecking, buttons: [locale.messages.later], cancelId: 0, signal: controller.signal })
          state = await updateSchedule.check(true)
        }
        if (state.phase === 'error' && state.failedOperation === 'check') { await showUpdateFailure(state); return }
        if (state.phase === 'idle') {
          await ordinaryMessageBox({ type: 'info', title: locale.messages.updateCheckTitle,
            message: locale.messages.updateCurrent,
            detail: formatDesktopMessage(locale.messages.updateCurrentDetail, { version: app.getVersion() }) })
          return
        }
        if (state.phase === 'ready' || (state.phase === 'error' && state.failedOperation === 'install')) {
          if (state.version !== undefined) {
            failedOperation = 'install'
            await showUpdateFailure(await updates.install(state.version))
          }
          return
        }
        if (state.phase !== 'available' && !(state.phase === 'error' && state.failedOperation === 'download')) return
        if (state.version !== undefined) {
          // The changelog accompanies every download confirmation; a failed read only omits it.
          const fetchNotes = (input: string, init: RequestInit): Promise<Response> => net.fetch(input, init)
          const releaseNotes = await fetchNovaFlowReleaseNotes(state.version, fetchNotes, AbortSignal.timeout(10_000))
            .catch((_notesError: unknown) => '')
          const result = await ordinaryMessageBox({ title: locale.messages.updateCheckTitle,
            message: formatDesktopMessage(locale.messages.updateAvailable, { version: state.version }),
            detail: locale.messages.updateDetail, releaseNotes,
            buttons: [locale.messages.updateDownload], cancelId: 1 })
          if (result.response !== 0) return
          controller?.abort()
          failedOperation = 'download'
          await showUpdateFailure(await downloadUpdate(state.version))
        }
      } finally {
        controller?.abort()
        if (controller !== undefined) ordinaryDialogs.delete(controller)
        await progress
      }
    }).catch((error: unknown) => showUpdateFailure({ phase: 'error', failedOperation,
      message: desktopErrorState(error).message }))
      .finally(() => { promptOperation = undefined })
    return promptOperation
  }

  const automaticCheck = (): void => {
    if (!quitting) void updateSchedule.check().catch((error: unknown) => { console.error(error) })
  }
  powerMonitor.on('resume', automaticCheck)
  app.on('will-quit', () => {
    updateSchedule.dispose()
    powerMonitor.off('resume', automaticCheck)
    updates.dispose()
  })

  app.setAboutPanelOptions({
    applicationName: 'NovaFlow',
    applicationVersion: app.getVersion(),
    // The release has no separate build number; omit Electron's bundle version.
    version: '',
    copyright: '',
    iconPath: applicationIconPath(),
  })
  // A custom application menu replaces Electron's default menu, so macOS needs
  // its standard menus and application hide commands declared explicitly.
  // Keep app.name stable: Electron derives its default userData directory from it.
  const darwin = process.platform === 'darwin'
  const hideCommands: MenuItemConstructorOptions[] = darwin
    ? [{ role: 'hide', label: currentDesktopLocale().messages.hideApplication },
      { role: 'hideOthers', label: currentDesktopLocale().messages.hideOtherApplications },
      { role: 'unhide', label: currentDesktopLocale().messages.showAllApplications }, { type: 'separator' }]
    : []
  const applicationItems = (): MenuItemConstructorOptions[] => [
    // Only macOS has a system About panel; elsewhere Electron's fallback is a plain
    // message box, so the shell shows its own dimmed dialog instead.
    darwin
      ? { label: currentDesktopLocale().messages.aboutMenu, role: 'about' }
      : { label: currentDesktopLocale().messages.aboutMenu,
        click: () => { void showAbout().catch((error: unknown) => { console.error(error) }) } },
    { type: 'separator' },
    { label: novaFlowAccountCopy(currentDesktopLocale().id).title, click: () => {
      mainWindow?.webContents.send('novaflow:open')
      mainWindow?.show()
    } },
    { label: currentDesktopLocale().messages.checkUpdatesMenu, click: () => { void openUpdates(true) } },
    ...process.platform === 'darwin' || process.platform === 'win32'
      ? [{ label: currentDesktopLocale().messages.cliCommandMenu, click: () => { void commandManager.show() } }] : [],
    ...development ? [
      { type: 'separator' as const },
      { label: currentDesktopLocale().messages.reloadPageMenu, role: 'reload' as const },
      { label: currentDesktopLocale().messages.restartAppHostMenu, click: () => {
        if (quitting) return
        app.relaunch()
        quitWithoutConfirmation()
      } },
    ] : [],
    { type: 'separator' },
    ...hideCommands,
    { role: 'quit', label: darwin ? currentDesktopLocale().messages.quitApplication : currentDesktopLocale().messages.exitApplication },
  ]
  const devToolsItems: MenuItemConstructorOptions[] = [
    { role: 'toggleDevTools', visible: false },
    { role: 'toggleDevTools', visible: false, accelerator: 'F12' },
  ]
  // Windows and Linux open these commands from the caption menus; their native menu keeps only hidden shortcuts.
  const refreshApplicationMenu = (): void => {
    Menu.setApplicationMenu(Menu.buildFromTemplate(darwin ? [
      { label: app.name, submenu: [...applicationItems(), ...devToolsItems] },
      shortcuts.fileMenu(currentDesktopLocale().messages), { role: 'editMenu' }, { role: 'windowMenu' },
    ] : devToolsItems))
    tray?.relabel()
  }
  refreshApplicationMenu()
  // Windows picks a bitmap from the multi-size ICO; Linux status notifiers scale one PNG to the panel.
  const trayIconPath = process.platform === 'linux'
    ? development ? join(app.getAppPath(), 'resources', 'tray-linux.png') : join(process.resourcesPath, 'tray.png')
    : development ? join(app.getAppPath(), 'resources', 'tray-windows.ico') : join(process.resourcesPath, 'tray.ico')
  if (process.platform === 'win32' || process.platform === 'linux') {
    // The tray is the way back to a hidden window; without it, relaunching the application still focuses it.
    try {
      tray = new DesktopTray({ iconPath: trayIconPath, locale: currentDesktopLocale,
        open: () => { focusPrimaryWindow() }, quit: () => { app.quit() } })
    } catch (error) { console.warn('desktop tray: unavailable', error) }
  }
  // Linux displays the icon only where a panel hosts StatusNotifierItems, which stock GNOME does not; there a
  // hidden window would have no visible way back, so closing minimizes to the taskbar instead.
  const closesToTray = process.platform === 'win32'
    || (process.platform === 'linux' && tray !== undefined && await statusNotifierHostRegistered())
  // Linux recorded the taskbar acknowledgement under the original name, so its tray acknowledgement has its own.
  const backgroundMarker = process.platform === 'linux' && closesToTray ? 'background-tray-confirmed' : 'background-close-confirmed'
  const backgroundNotice = process.platform === 'win32' || process.platform === 'linux'
    ? new DesktopBackgroundNotice({ markerPath: join(app.getPath('userData'), backgroundMarker),
      locale: () => locale, destination: closesToTray ? 'tray' : 'taskbar',
      show: ordinaryMessageBox, focus: () => { updateDialog.focus() } })
    : undefined
  const quitConfirmation = new DesktopQuitConfirmation({
    locale: () => locale,
    inspect: () => backend.host?.inspectQuit(),
    // No owner window: a hidden window stays hidden and the native box is its own top-level window.
    show: options => dialog.showMessageBox(options),
    // macOS raises the open alert with the application; Electron exposes no handle to the Windows task
    // dialog, so a repeated request there only joins the open decision.
    focus: () => { if (process.platform === 'darwin') app.focus({ steal: true }) },
    // The task dialog draws its main icon at the system icon size; the multi-size ICO yields that
    // size directly, where the 1024 px PNG would be scaled down by GDI.
    ...(process.platform === 'win32' ? { icon: nativeImage.createFromPath(trayIconPath) } : {}),
  })

  if (usesCaptionOverlay()) {
    ipcMain.handle(DESKTOP_IPC.windowsMenu, (event, name: unknown, x: unknown, y: unknown) => {
      assertDesktopSender(event, ['app'])
      if (mainWindow === undefined || event.sender !== mainWindow.webContents
        || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('desktop menu: rejected sender')
      if ((name !== 'application' && name !== 'edit')
        || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)
        || x < 0 || y < 0 || x > 100_000 || y > 100_000) throw new Error('desktop menu: invalid popup request')
      const window = mainWindow
      // Editor-owned history listens to key events rather than Chromium's native undo stack.
      const editItem = (label: string, keyCode: string, modifiers: Array<'control'>, accelerator?: string): MenuItemConstructorOptions => ({
        label,
        ...(accelerator === undefined ? {} : { accelerator }),
        click: () => {
          shortcuts.sendEditingKey(keyCode, modifiers)
        },
      })
      const items: MenuItemConstructorOptions[] = name === 'application' ? applicationItems() : [
        editItem(currentDesktopLocale().messages.undo, 'Z', ['control'], 'Ctrl+Z'),
        editItem(currentDesktopLocale().messages.redo, 'Y', ['control'], 'Ctrl+Y'),
        { type: 'separator' },
        editItem(currentDesktopLocale().messages.cut, 'X', ['control'], 'Ctrl+X'),
        editItem(currentDesktopLocale().messages.copy, 'C', ['control'], 'Ctrl+C'),
        editItem(currentDesktopLocale().messages.paste, 'V', ['control'], 'Ctrl+V'),
        editItem(currentDesktopLocale().messages.delete, 'Delete', []),
        { type: 'separator' },
        editItem(currentDesktopLocale().messages.selectAll, 'A', ['control'], 'Ctrl+A'),
      ]
      const zoom = mainWindow.webContents.getZoomFactor()
      return new Promise<void>((resolve) => {
        Menu.buildFromTemplate(items).popup({ window, x: Math.round(x * zoom), y: Math.round(y * zoom), callback: resolve })
      })
    })
    ipcMain.on(DESKTOP_IPC.windowsAppearance, (event, language: unknown, color: unknown, symbolColor: unknown) => {
      if (mainWindow === undefined || event.sender !== mainWindow.webContents
        || event.senderFrame !== mainWindow.webContents.mainFrame) return
      if (!event.senderFrame.url.startsWith(`${SCHEME}://app/`)) return
      if (typeof language === 'string' && /^[a-zA-Z]+(?:-[a-zA-Z0-9]+)*$/u.test(language)) {
        windowsLanguage = language
      }
      // Empty colors precede client stylesheet installation; only CSS color values cross IPC.
      const validColor = (value: unknown): value is string => typeof value === 'string'
        && /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/iu.test(value)
      if (!validColor(color) || !validColor(symbolColor)) return
      caption = { color, symbolColor }
      paintCaption(mainWindow)
    })
  }

  const hideMainWindow = (window: BrowserWindow): void => {
    if (process.platform === 'linux' && !closesToTray) {
      // Without a visible tray icon, the taskbar entry of a minimized window is the way back.
      window.minimize()
    } else if (process.platform === 'darwin' && window.isFullScreen()) {
      // Hiding a fullscreen window leaves an empty black space; leave fullscreen first.
      window.once('leave-full-screen', () => { if (!window.isDestroyed()) window.hide() })
      window.setFullScreen(false)
    } else {
      window.hide()
    }
  }
  const createMainWindow = (): BrowserWindow => {
    configureAccountSession()
    const window = createWindow(appPreload, false, true, accountScope.partition)
    mainWindow = window
    browserGuests.bind(window, (guest, name) => shortcuts.attachGuest(window, guest, name))
    shortcuts.attach(window)
    window.on('focus', automaticCheck)
    // Closing hides, or minimizes on Linux without a tray: the page and the Host keep running, and the next show
    // resumes the same document.
    window.on('close', (event) => {
      if (quitting || shellInstallerOwnsQuit || sessionEnding) return
      event.preventDefault()
      if (updateDialog.isOpen) { updateDialog.focus(); return }
      const hide = (): void => {
        if (!quitting && !shellInstallerOwnsQuit && !sessionEnding && !window.isDestroyed()) hideMainWindow(window)
      }
      if (backgroundNotice === undefined) hide()
      else backgroundNotice.close(hide)
    })
    if (process.platform === 'win32') {
      // Shutdown, restart, and log-off must not wait on a confirmation. query-session-end is only a
      // question that another application can veto without any follow-up message, so it does not count.
      window.on('session-end', () => { sessionEnding = true })
    } else {
      // The macOS power-off notification arrives before the terminate request; a cancelled shutdown
      // leaves the process running, and user attention on the window shows the session continues.
      window.on('focus', () => { sessionEnding = false })
      window.on('show', () => { sessionEnding = false })
    }
    window.on('closed', () => { if (mainWindow === window) mainWindow = undefined })
    window.webContents.on('console-message', (details) => {
      if (details.level !== 'error') return
      rendererConsole.push(`${details.sourceId}:${String(details.lineNumber)} ${details.message}`)
    })
    window.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (isMainFrame && code !== -3 && !quitting && !window.isDestroyed()) {
        reportFatal(new Error(`Desktop page failed to load: ${url} (${String(code)}: ${description})`), 'renderer')
      }
    })
    window.webContents.on('preload-error', (_event, _path, error) => {
      if (!quitting && !window.isDestroyed()) reportFatal(error, 'renderer')
    })
    window.webContents.on('render-process-gone', (_event, details) => {
      navigation = undefined
      if (!quitting && !window.isDestroyed() && details.reason !== 'clean-exit') {
        reportFatal(new Error(`Desktop renderer exited: ${details.reason}`), 'renderer')
      }
    })
    return window
  }
  const enterWorkspace = async (): Promise<void> => {
    if (quitting) return
    const window = mainWindow ?? createMainWindow()
    await navigateMain(applicationUrl)
    if (isQuitting() || recovery.active || window.isDestroyed()) return
    window.show()
    enteredWorkspace = true
    if (raiseAfterUpdate) {
      raiseAfterUpdate = false
      window.moveTop()
      window.focus()
    }
    if (development && process.env.DSH_DESKTOP_OPEN_DEVTOOLS !== '0') {
      window.webContents.openDevTools({ mode: 'detach' })
    }
  }
  const openInitialWindow = async (): Promise<void> => {
    if (quitting || recovery.active) return
    await enterWorkspace()
    // The preload keeps the request until model settings are ready on first use.
    const credentials = await settingsBackend?.read()
    if (credentials?.hasApiKey === false && novaflow.getSnapshot().account.status !== 'signed-in') {
      mainWindow?.webContents.send('novaflow:open')
    }
  }
  focusPrimaryWindow = () => {
    if (quitting || accountSwitching) return
    const window = mainWindow
    if (window === undefined || window.isDestroyed()) {
      try { createMainWindow() } catch (error) { reportFatal(error, 'main'); return }
      void (backend.state.phase === 'ready' ? openInitialWindow() : navigateMain(applicationUrl)).catch((error: unknown) => { reportFatal(error, 'main') })
      return
    }
    // Startup selects the visible window before activation may reveal the workspace.
    if (!enteredWorkspace) return
    unminimize(window)
    window.show()
    window.focus()
  }


  app.on('activate', (_event, hasVisibleWindows) => {
    if (!hasVisibleWindows) focusPrimaryWindow()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !accountSwitching) app.quit()
  })
  if (process.platform !== 'win32') powerMonitor.on('shutdown', () => { sessionEnding = true })
  const finishQuit = (): void => {
    quitting = true
    shuttingDown = true
    if (releaseCheckTimer !== undefined) { clearTimeout(releaseCheckTimer); releaseCheckTimer = undefined }
    updateJournal?.action('quit-requested')
    quitConfirmation.dispose()
    backgroundNotice?.dispose()
    tray?.dispose()
    if (mainWindow !== undefined && !mainWindow.isDestroyed()) mainWindow.hide()
    updateSchedule.dispose()
    updateDialog.dispose()
    quotaDialog.dispose()
    topUpDialog.dispose()
    void Promise.all([backend.close(), closeNovaFlow()])
      .catch((error: unknown) => { console.error(error) }).finally(() => { app.quit() })
  }
  app.on('before-quit', (event) => {
    if (shellInstallerOwnsQuit) {
      shuttingDown = true
      quitConfirmation.dispose()
      backgroundNotice?.dispose()
      updateJournal?.action('quit-requested')
      tray?.dispose()
      updateDialog.dispose()
      quotaDialog.dispose()
      topUpDialog.dispose()
      return
    }
    if (quitting) return
    event.preventDefault()
    if (skipQuitConfirmation || sessionEnding) { finishQuit(); return }
    void quitConfirmation.confirm().then((approved) => {
      if (quitting || shellInstallerOwnsQuit) return
      if (approved) { finishQuit(); return }
      // A cancelled quit before the workspace opens resumes startup; a backend still starting opens the window itself.
      if (!enteredWorkspace && backend.state.phase === 'ready') void openInitialWindow().catch((error: unknown) => { reportFatal(error, 'main') })
    }).catch((error: unknown) => { console.error(error); if (!quitting && !shellInstallerOwnsQuit) finishQuit() })
  })

  accountLifecycle.controller = new DesktopAccountSwitch(accountScope, {
    block() {
      accountSwitching = true
      accountAdmission = false
      void novaflowRelay.close().catch((error: unknown) => { reportFatal(error, 'main') })
      hostUrl = undefined
      hostCookie = undefined
      settingsBackend = undefined
      injections = []
      navigation = undefined
      enteredWorkspace = false
      for (const controller of ordinaryDialogs) controller.abort()
      mainWindow?.destroy()
      mainWindow = undefined
    },
    stop: async () => { await backend.stop(); novaflowHost = undefined },
    prepare: async (scope) => {
      await scopes.prepare(scope, lastAuthenticatedProfile)
      await novaflowRelay.close()
      novaflowRelay = await createRelay()
      accountScope = scope
      paths = resolveDesktopPaths(scope.home)
      manager = new DesktopProjectManager(paths, resources)
      modelCapacity = ModelCapacitySettings.load(scope.legacy
        ? novaFlowDataFile(app.getPath('userData'), 'model-capacity.json') : join(scope.home, 'model-capacity.json'))
      if (scope.authenticated) lastAuthenticatedProfile = paths.profile
    },
    start: async () => {
      await backend.start(async () => { await Promise.all([manager.applyRelease(), prepareHostEnvironment()]) })
    },
    reveal: async (scope) => {
      if (quitting || desktopAccountKey(desktopAccountIdentity(novaflow.getSnapshot())) !== scope.key) return
      accountAdmission = true
      accountSwitching = false
      createMainWindow()
      await openInitialWindow()
    },
    failed: (error) => { reportFatal(error, 'main') },
  })
  accountLifecycle.select = () => {
    if (quitting || shuttingDown || accountLifecycle.controller === undefined) return
    const operation = accountLifecycle.controller.select(scopes.resolve(desktopAccountIdentity(novaflow.getSnapshot())))
    startup = operation
    void operation.catch((_reportedFailure: unknown) => {
      // The switch reports its failure and retains the blocked state.
    }).finally(() => { if (startup === operation) startup = undefined })
  }
  mainWindow = createMainWindow()
  automaticCheck()
  await reconcileBackend().catch(() => undefined)
  // Window lifecycle callbacks run while backend startup is pending.
  if (isQuitting()) return
  const window = currentMainWindow()
  if (window !== undefined && development && process.env.DSH_DESKTOP_OPEN_DEVTOOLS !== '0') {
    window.webContents.openDevTools({ mode: 'detach' })
  }
  publishUpdate(updateState)
}

const ownsDesktopInstance = claimDesktopSingleInstance(app, () => { focusPrimaryWindow() })

if (ownsDesktopInstance) void app.whenReady().then(main).catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(error)
  const diagnosticFile = process.env.DSH_DESKTOP_DIAGNOSTIC_FILE
  if (diagnosticFile !== undefined) {
    await writeFile(diagnosticFile, `${error instanceof Error ? error.stack ?? message : message}\n`).catch(() => undefined)
  }
  reportFatal(error, 'main')
}).catch((error: unknown) => {
  console.error(error)
  app.exit(1)
})
