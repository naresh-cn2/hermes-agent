import type { AppUpdater, UpdateInfo } from 'electron-updater'

import { applyPackagedHandoff } from './packaged-handoff'

import type { UpdaterApplyResultWire, UpdaterStatusWire, UpdaterStrategy } from './index'

export interface NsisStrategyDeps {
  updater: Pick<AppUpdater, 'checkForUpdates' | 'downloadUpdate' | 'quitAndInstall' | 'on' | 'removeListener'>
  channel: string
  appVersion: string
  beforeInstall: () => Promise<void>
  onInstallFailure: () => Promise<void>
  emitProgress: (payload: { stage: string; message: string; percent: number | null }) => void
  log: (message: string) => void
}

/**
 * The Windows update owner.
 *
 * The shipped Windows installer is a classic NSIS setup executable, so the
 * update is another setup executable: electron-updater's NsisUpdater downloads
 * it and runs it over the installed copy. The macOS strategy cannot own it —
 * Squirrel.Mac verifies a signed .app and mounts a disk image, neither of
 * which exists on Windows — so Windows gets its own strategy instead of
 * borrowing the macOS one.
 */
export class NsisStrategy implements UpdaterStrategy {
  readonly mechanism = 'electron-updater' as const
  readonly canPrestage = true
  private applying = false
  private prepared: { version: string } | null = null
  private preparing: Promise<{ version: string } | null> | null = null

  constructor(private readonly deps: NsisStrategyDeps) {}

  preparedVersion(): string | undefined {
    return this.prepared?.version
  }

  async check(): Promise<UpdaterStatusWire> {
    if (this.applying) {
      throw new Error('An update is already in progress.')
    }

    const { status } = await this.checkRelease()

    return status
  }

  async prepare(): Promise<{ version: string } | null> {
    if (this.applying) {
      return null
    }

    if (this.preparing) {
      return this.preparing
    }

    const run = (async (): Promise<{ version: string } | null> => {
      const outcome = await this.prepareRelease()

      return outcome.kind === 'ready' ? { version: outcome.version } : null
    })()

    this.preparing = run

    try {
      return await run
    } finally {
      if (this.preparing === run) {
        this.preparing = null
      }
    }
  }

  private async prepareRelease(): Promise<{ kind: 'ready'; version: string } | { kind: 'up-to-date' }> {
    const { status, info } = await this.checkRelease()

    if (!status.updateAvailable) {
      this.prepared = null

      return { kind: 'up-to-date' }
    }

    if (this.prepared?.version !== info.version) {
      this.prepared = null
      // The setup executable IS the update: electron-updater keeps it as the
      // installer it runs over the installed copy.
      await this.deps.updater.downloadUpdate()
      this.prepared = { version: info.version }
    }

    return { kind: 'ready', version: info.version }
  }

  private async checkRelease(): Promise<{ status: UpdaterStatusWire; info: UpdateInfo }> {
    const result = await this.deps.updater.checkForUpdates()

    if (!result) {
      throw new Error('The Windows updater is not active for this app.')
    }

    if (!result.isUpdateAvailable) {
      this.prepared = null
    }

    const preparedVersion =
      result.isUpdateAvailable && this.prepared?.version === result.updateInfo.version ? this.prepared.version : undefined

    return {
      info: result.updateInfo,
      status: {
        supported: true,
        mechanism: this.mechanism,
        prestageSupported: true,
        preparedVersion,
        prestageStatus: preparedVersion ? 'ready' : undefined,
        currentVersion: this.deps.appVersion,
        channel: this.deps.channel,
        latestTag: `v${result.updateInfo.version}`,
        updateAvailable: result.isUpdateAvailable,
        fetchedAt: Date.now()
      }
    }
  }

  async apply(): Promise<UpdaterApplyResultWire> {
    if (this.applying) {
      throw new Error('An update is already in progress.')
    }

    this.applying = true

    const progress = ({ percent }: { percent: number }): void => {
      this.deps.emitProgress({ stage: 'fetch', message: 'Downloading the OPEN-VERSE update.', percent })
    }

    this.deps.updater.on('download-progress', progress)

    try {
      if (this.preparing) {
        await this.preparing.catch(() => null)
      }

      return await applyPackagedHandoff(
        {
          teardown: this.deps.beforeInstall,
          restore: this.deps.onInstallFailure,
          emitProgress: this.deps.emitProgress
        },
        async (stop: () => Promise<void>): Promise<UpdaterApplyResultWire> => {
          const outcome = await this.prepareRelease()

          if (outcome.kind === 'up-to-date') {
            return { ok: true, updateAvailable: false, mechanism: this.mechanism }
          }

          await stop()
          this.deps.emitProgress({
            stage: 'restart',
            message: 'Restarting OPEN-VERSE to install the update.',
            percent: 100
          })
          this.install()

          return { ok: true, bundled: true, handedOff: true, mechanism: this.mechanism }
        }
      )
    } finally {
      this.deps.updater.removeListener('download-progress', progress)
      this.applying = false
    }
  }

  /**
   * Hand the update over to the installer.
   *
   * Not silent: the NSIS setup executable keeps its own UI, so the user sees
   * what is happening. --force-run restarts OPEN-VERSE once the new version
   * is in place. A failed install surfaces as electron-updater's 'error'
   * event, which the client logs.
   */
  private install(): void {
    this.deps.updater.quitAndInstall(false, true)
  }
}
