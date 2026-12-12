import { describe, expect, it, vi } from 'vitest'

import { NsisStrategy, type NsisStrategyDeps } from './nsis'

function updateInfo(version = '2.1.0') {
  return {
    version,
    files: [{ url: `OPEN-VERSE-${version}-win64-setup.exe`, sha512: 'x', size: 1 }],
    path: `OPEN-VERSE-${version}-win64-setup.exe`,
    sha512: 'x',
    releaseDate: '2026-01-01T00:00:00.000Z'
  }
}

function harness(options: { available?: boolean } = {}) {
  const info = updateInfo()
  const updater = {
    checkForUpdates: vi.fn(async () => ({
      updateInfo: info,
      isUpdateAvailable: options.available ?? true,
      versionInfo: info
    })),
    downloadUpdate: vi.fn(async () => ['OPEN-VERSE-2.1.0-win64-setup.exe']),
    quitAndInstall: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn()
  }
  const beforeInstall = vi.fn(async () => undefined)
  const onInstallFailure = vi.fn(async () => undefined)
  const emitProgress = vi.fn()
  const deps: NsisStrategyDeps = {
    updater,
    channel: 'stable',
    appVersion: '2.0.0',
    beforeInstall,
    onInstallFailure,
    emitProgress,
    log: vi.fn()
  }

  return { strategy: new NsisStrategy(deps), updater, beforeInstall, onInstallFailure, emitProgress }
}

describe('the Windows NSIS strategy', () => {
  it('reports the channel and the available update', async () => {
    const { strategy } = harness()

    await expect(strategy.check()).resolves.toMatchObject({
      supported: true,
      mechanism: 'electron-updater',
      channel: 'stable',
      currentVersion: '2.0.0',
      latestTag: 'v2.1.0',
      updateAvailable: true
    })
  })

  it('stops the backend before the installer runs, and lets the app come back', async () => {
    const { strategy, updater, beforeInstall, onInstallFailure } = harness()

    const result = await strategy.apply()

    expect(beforeInstall).toHaveBeenCalledTimes(1)
    expect(onInstallFailure).not.toHaveBeenCalled()
    // The setup executable IS the update: electron-updater runs it over the
    // installed copy, and --force-run brings OPEN-VERSE back afterwards.
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true)
    expect(result).toMatchObject({ ok: true, bundled: true, handedOff: true, mechanism: 'electron-updater' })
  })

  it('restores the backend when the install fails', async () => {
    const { strategy, updater, beforeInstall, onInstallFailure } = harness()
    updater.quitAndInstall.mockImplementation(() => {
      throw new Error('the installer could not start')
    })

    await expect(strategy.apply()).rejects.toThrow('the installer could not start')
    expect(beforeInstall).toHaveBeenCalledTimes(1)
    expect(onInstallFailure).toHaveBeenCalledTimes(1)
  })

  it('downloads the installer in the background so the apply can reuse it', async () => {
    const { strategy, updater } = harness()

    await expect(strategy.prepare()).resolves.toEqual({ version: '2.1.0' })
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(strategy.preparedVersion()).toBe('2.1.0')
  })
})
