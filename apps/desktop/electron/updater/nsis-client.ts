import electronUpdater from 'electron-updater'

import feedContract from '../../update-feed.cjs'

import { NsisStrategy, type NsisStrategyDeps } from './nsis'

/** What the client is given; the updater itself is the client's own. */
export type NsisClientDeps = Omit<NsisStrategyDeps, 'updater'>

/**
 * The Windows client.
 *
 * The channel names the feed file the generic provider asks for: `stable.yml`
 * on Windows. It must be the same channel electron-builder baked into
 * app-update.yml, or the updater requests a file the release never published.
 */
export function createNsisStrategy(
  deps: NsisClientDeps,
  updater: InstanceType<typeof electronUpdater.NsisUpdater> = new electronUpdater.NsisUpdater()
): NsisStrategy {
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = false
  updater.autoRunAppAfterInstall = true
  updater.channel = deps.channel
  // A stable channel never takes a prerelease; the canary channel must.
  updater.allowPrerelease = deps.channel !== feedContract.STABLE_CHANNEL
  // Setting channel enables downgrades in electron-updater. This app never does.
  updater.allowDowngrade = false
  updater.on('error', error => deps.log(`Windows updater: ${error.message}`))

  return new NsisStrategy({ ...deps, updater })
}
