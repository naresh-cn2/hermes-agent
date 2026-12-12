import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, test } from 'vitest'
import { markIconsToolsetCommonJS, flattenNsisBundle } from './prepare-packaging-tools.mjs'

/** @type {string[]} */
const roots = []
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })))

/**
 * Mirrors the packaged layout that breaks without the fix: an `icons` toolset
 * whose nearest enclosing package.json declares "type":"module" (the desktop
 * app's), so Node treats a .js script in it as a module.
 * @returns {{ out: string, icons: string }}
 */
function iconsFixture() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'packager-icons-'))
  roots.push(out)
  fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}')
  const icons = path.join(out, 'icons')
  fs.mkdirSync(icons)
  fs.writeFileSync(path.join(icons, 'icon-tool.js'),
    'const fs = require("node:fs"); process.stdout.write("commonjs ran")\n')
  return { out, icons }
}

test('icons toolset is marked CommonJS so Node can run the bundled icon-tool.js', () => {
  const { out, icons } = iconsFixture()

  // Red on the base: without the marker the script is treated as ESM, so
  // require is undefined and the run fails (the #132172 failure).
  const before = spawnSync(process.execPath, [path.join(icons, 'icon-tool.js')], { encoding: 'utf8' })
  assert.notEqual(before.status, 0)
  assert.match(before.stderr, /require is not defined|ES module/i)

  markIconsToolsetCommonJS(out)

  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(icons, 'package.json'), 'utf8')), { type: 'commonjs' })
  const after = spawnSync(process.execPath, [path.join(icons, 'icon-tool.js')], { encoding: 'utf8' })
  assert.equal(after.status, 0)
  assert.match(after.stdout, /commonjs ran/)
})

test('marking the icons toolset CommonJS is idempotent', () => {
  const { out, icons } = iconsFixture()
  markIconsToolsetCommonJS(out)
  markIconsToolsetCommonJS(out)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(icons, 'package.json'), 'utf8')), { type: 'commonjs' })
})

/**
 * Mirrors the unified NSIS bundle: a batch entrypoint at the root and the
 * classic layout (Bin/, Include/, Plugins/) under windows/.
 * @returns {string}
 */
function nsisBundleFixture() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'packager-nsis-'))
  roots.push(out)
  const windows = path.join(out, 'windows')
  fs.mkdirSync(path.join(windows, 'Bin'), { recursive: true })
  fs.mkdirSync(path.join(windows, 'Include'), { recursive: true })
  fs.mkdirSync(path.join(windows, 'Plugins', 'x86-unicode'), { recursive: true })
  fs.writeFileSync(path.join(windows, 'Bin', 'makensis.exe'), 'binary')
  fs.writeFileSync(path.join(windows, 'Include', 'MUI2.nsh'), '!include')
  fs.writeFileSync(path.join(windows, 'Plugins', 'x86-unicode', 'nsDialogs.dll'), 'plugin')
  fs.writeFileSync(path.join(windows, 'nsisconf.nsh'), '!define')
  fs.writeFileSync(path.join(out, 'makensis.cmd'), '@echo off\r\n"%~dp0windows\\makensis.exe" %*\r\n')
  fs.writeFileSync(path.join(out, 'elevate.exe'), 'binary')
  fs.mkdirSync(path.join(out, 'mac'))
  fs.mkdirSync(path.join(out, 'linux'))
  return out
}

test('the NSIS bundle is flattened so makensis is called without the batch entrypoint', () => {
  const root = nsisBundleFixture()

  assert.equal(flattenNsisBundle(root), true)

  // The batch entrypoint is the whole problem: cmd.exe doubles the quotes of
  // the arguments it forwards, and NSIS never finds the end of a quoted value
  // that contains spaces.
  assert.equal(fs.existsSync(path.join(root, 'makensis.cmd')), false)
  // electron-builder calls <root>/Bin/makensis.exe with NSISDIR=<root>.
  assert.equal(fs.existsSync(path.join(root, 'Bin', 'makensis.exe')), true)
  assert.equal(fs.existsSync(path.join(root, 'nsisconf.nsh')), true)
  assert.equal(fs.existsSync(path.join(root, 'Include', 'MUI2.nsh')), true)
  assert.equal(fs.existsSync(path.join(root, 'Plugins', 'x86-unicode', 'nsDialogs.dll')), true)
  // elevate.exe stays reachable: electron-builder looks for it at the root.
  assert.equal(fs.existsSync(path.join(root, 'elevate.exe')), true)
})

test('flattening a bundle that already has the classic layout changes nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'packager-nsis-legacy-'))
  roots.push(root)
  fs.mkdirSync(path.join(root, 'Bin'), { recursive: true })
  fs.writeFileSync(path.join(root, 'Bin', 'makensis.exe'), 'binary')

  assert.equal(flattenNsisBundle(root), false)
  assert.equal(fs.existsSync(path.join(root, 'Bin', 'makensis.exe')), true)
})