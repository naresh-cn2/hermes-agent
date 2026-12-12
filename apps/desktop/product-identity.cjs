// The desktop product identity — THE single source for every name-shaped
// value a variant owns. HERMES_DESKTOP_VARIANT=light builds "OPEN-VERSE
// Light", the remote-only client; everything else is full "OPEN-VERSE".
//
// OPEN-VERSE is a CN2-branded build of the OPEN-VERSE desktop app. The
// runtime underneath is unchanged — only the names, ids and artwork the user
// sees are ours. The `cliName` stays the runtime's own command ("hermes")
// because it names the Python entry point the payload actually ships; the
// Windows GUI executable and every installer label use `displayName`.
//
// Consumed at build time by electron-builder.config.cjs (packaging
// identity). electron/product-identity.ts is the typed runtime accessor.
// @ts-check
/// <reference types="node" />
'use strict'

// The default variant is the unpackaged dev build: it must stay distinct from
// the shipped `bundled` product on every OS-visible marker, or a `pnpm dev`
// instance and an installed OPEN-VERSE would share one userData dir, one
// single-instance lock and one uninstall entry. `bundled` is the product that
// ships (it carries the agent payload) and keeps `dev.cn2.openverse`, the app
// id every released OPEN-VERSE installer has always installed under.
const variants = {
  '': {
    display: 'OPEN-VERSE Dev',
    pascal: 'OpenVerseDev',
    appId: 'dev.cn2.openverse-dev'
  },
  light: {
    display: 'OPEN-VERSE Light',
    pascal: 'OpenVerseLight',
    appId: 'dev.cn2.openverse-light'
  },
  bundled: {
    display: 'OPEN-VERSE',
    pascal: 'OpenVerse',
    appId: 'dev.cn2.openverse'
  }
}

const variant = process.env.HERMES_DESKTOP_VARIANT || ''
if (!['', 'light', 'bundled', 'store'].includes(variant)) {
  throw new Error(`Unknown HERMES_DESKTOP_VARIANT ${variant}. expected one of (empty), light, bundled, store`)
}

// 'store' is a Store-submission packaging identity layered on the bundled
// variant: same Electron app (displayName/appId/appNamePascal -> shared
// userData + single-instance lock with the out-of-store install), different
// MSIX package identity. The Store re-signs on submission.
const store = variant === 'store'
const light = variant === 'light'
const name = variants[store ? 'bundled' : (variant || '')]

// The electron-updater feed family this build PUBLISHES to. A canary tag
// (canary.YYYYMMDDTHHMMSSZ-vX.Y.Z) publishes under the canary feeds; stable
// tags under the stable ones. Keyed on the payload tag so the one release
// workflow serves both channels — a canary build can never overwrite the
// stable feed file, and vice versa. The feed FILE names are the feed
// contract's business (update-feed.cjs): the stable channel publishes
// stable.yml / stable-mac.yml / stable-linux.yml, and the installed client
// asks for exactly those.
const canary = /^canary\.20\d{6}T\d{6}Z-v\d+\.\d+\.\d+$/.test(process.env.HERMES_PAYLOAD_TAG || '')

// Nonstable installs own their package family and local desktop state. The
// seven-character commit suffix also names the CLI and fits MSIX's name cap.
const buildCommitEnv = process.env.HERMES_BUILD_COMMIT || ''
const buildCommit = /^[a-f0-9]{40}$/.test(buildCommitEnv) ? buildCommitEnv.slice(0, 7) : null
// A commit build's claim tag (commit.YYYYMMDDTHHMMSSZ-vX.Y.Z) names a commit build: it must carry the
// commit identity, never fall through to the stable identity and its `latest` feed.
if (/^commit\./.test(process.env.HERMES_PAYLOAD_TAG || '') && !buildCommit) {
  throw new Error('A commit build tag requires HERMES_BUILD_COMMIT (the commit identity)')
}
const displayName = buildCommit
  ? `${name.display} ${buildCommit}`
  : canary
    ? `${name.display} Canary`
    : name.display

const kebabSuffix = buildCommit ? `-${buildCommit}` : canary ? '-canary' : ''
const pascalSuffix = buildCommit ? `Commit${buildCommit}` : canary ? 'Canary' : ''
// The payload's own CLI command. The runtime ships a Python entry point
// called "hermes"; renaming it here would break every command the desktop
// app and the bundled runtime resolve against, so it stays as the runtime
// names it. The GUI executable, installer labels and window titles use
// `displayName`.
const cliName = `${light ? 'hermes-light' : 'hermes'}${kebabSuffix}`
// A canary builds the Store package too (the canary runs every stable lane), but only stable
// releases ever submit one: canary publication never reaches the Store job.
if (store && buildCommit) {
  throw new Error('Store packaging is only eligible for release tags')
}

/** @typedef {import("./product-identity.d.cts")} ProductIdentity */

/** @type {ProductIdentity} */
const identity = {
  store,
  light,
  displayName,
  // The kebab suffix keeps a canary/commit install's registry entry, userData
  // dir and single-instance lock away from the stable one, exactly the way the
  // display name and pascal name do.
  appId: `${name.appId}${kebabSuffix}`,
  // Store and commit builds do not publish a release feed.
  channel: store || buildCommit ? null : light ? (canary ? 'light-canary' : 'light') : (canary ? 'canary' : 'latest'),
  appNamePascal: `${name.pascal}${pascalSuffix}`,
  // The artifact name stem is a *channel-safe identifier* (the release-channel
  // protocol and Python's validate_identity both cap it at [A-Za-z0-9]), so it
  // is the variant's pascal name, never the brand. Installer filenames are
  // brand-literal (`OPEN-VERSE-2.0.0-win64-setup.exe`) and come from the
  // electron-builder config, not from this field.
  artifactNamePascal: name.pascal,
  windowsExecutableName: kebabSuffix ? cliName : displayName,
  cliName,
  msixAppIdWithOrg: `CN2.${name.pascal}${pascalSuffix}`,
  ...(store
    ? {
        storeMsix: {
          // Partner Center publisher identity (the account's publisher ID) —
          // validated + re-signed by the Store on submission. Canary builds use
          // a distinct non-production identity name so a staged canary bundle
          // can never pass for a stable Partner Center submission.
          identityName: canary ? 'CN2Inc.OpenVerseCanary' : 'CN2Inc.OpenVerse',
          publisher: 'CN=EE6D86E4-606F-4E38-B940-AD7248C9D519',
          publisherDisplayName: 'CN2 Inc.'
        }
      }
    : {})
}

const { channelBuildRequest } = require('../../scripts/msix-shared.mjs')
const request = channelBuildRequest()

// A channel created with --branding stable copies stable's identity, so it IS
// the regular app. It must also run like one: a token would make the runtime
// pin a userData dir and single-instance lock that installed stable doesn't use.
// The updater reads the token from the stamped request, not from this export.
const officialChannel =
  request !== null &&
  ['appId', 'displayName', 'appNamePascal', 'artifactNamePascal', 'windowsExecutableName', 'cliName', 'msixAppIdWithOrg'].every(
    key => request.identity[key] === identity[key]
  )

module.exports = !request
  ? identity
  : Object.freeze(
      officialChannel
        ? { ...identity, channel: request.channel }
        : { ...request.identity, store: false, light: false, channel: request.channel }
    )
