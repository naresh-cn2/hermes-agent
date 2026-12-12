/**
 * The packaged-lifecycle harness's two contracts.
 *
 * READINESS — the packaged app must really have brought up an agent gateway.
 * Two independent signals have to agree:
 *
 *   1. the gateway's OWN record, `<HERMES_HOME>/gateway_state.json`, says the
 *      gateway is running (it names the pid that owns the home), and
 *   2. the LIVE health endpoint answers `GET <api_origin>/api/health` with
 *      200 — the anonymous route the app itself probes.
 *
 * The harness used to scan `desktop.log` for `HERMES_BACKEND_READY port=<N>`.
 * That sentinel belonged to the old `hermes serve` backend; the local
 * gateway never printed it, so the check waited out its whole timeout on a
 * perfectly healthy app and then failed the release build.
 *
 * TEARDOWN — the sandbox must go, even on Windows, where a still-running
 * child keeps a handle on files under it. The detached gateway survives the
 * app by design (it owns the bots), so the harness kills the processes it
 * started BEFORE removing the tree, retries the removal with a backoff, and
 * never fails a healthy run because the removal did not succeed.
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

/** The gateway's own liveness record. */
const GATEWAY_STATE_FILE = 'gateway_state.json'
/** The pid files the gateway writes next to it; all of them name the same pid. */
const GATEWAY_PID_FILES = [GATEWAY_STATE_FILE, 'gateway.pid', 'gateway.lock']

/**
 * Transient scratch is not loss.
 *
 * A healthy later session cleans up after itself: it rotates the config
 * backups, it removes the default-plugin preflight markers once the plugins
 * are installed, and it drops the per-process plugin snapshot root when the
 * process that made it exits. Those entries may exist in one snapshot and
 * not in the next without anything the user owns having been lost.
 */
const TRANSIENT_ENTRY_PATTERNS = [
  /\.(tmp|lock|part)$/i,
  // Rotating config backups: config.yaml.good.<stamp> / config.yaml.corrupt.<stamp>.
  /\.(good|corrupt)\.\d{6,}-\d{6}$/i,
  // The default-plugin preflight's own markers.
  /^default-plugins\.(installing-.+|pass)$/i,
  // A plugin install's staging directory (removed when the install ends).
  /^\.install-/i,
  // The install-id stamp's temp file.
  /^\.install_id-/i,
  // A per-process plugin snapshot root (removed on a normal exit).
  /^owned-[0-9a-z]+$/i,
  // A sweep's claim on a dead snapshot root.
  /^\.reaping-/i
]

/** True when an entry is scratch a later session may legitimately clean up. */
export function isTransientEntry(name) {
  return TRANSIENT_ENTRY_PATTERNS.some(pattern => pattern.test(name))
}

/**
 * The tree the daemon owns outright.
 *
 * The detached gateway installs, upgrades and removes plugins on its own
 * schedule, so a plugin appearing or disappearing between two snapshots says
 * nothing about the app's quit - it says the daemon was working. Everything
 * else in the home is state the app must not lose.
 */
const DAEMON_OWNED_TREES = new Set(['plugins'])

/**
 * The home's own tree, as names only (depth 2), without the scratch.
 *
 * Names, not contents: the check is about what the home HOLDS, and a file
 * the daemon rewrites in place (a heartbeat) has not changed the home.
 */
export function snapshotHome(root) {
  const out = []
  const walk = (dir, depth) => {
    if (depth > 2) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (isTransientEntry(entry.name)) continue
      if (depth === 0 && DAEMON_OWNED_TREES.has(entry.name)) continue
      const rel = path.relative(root, path.join(dir, entry.name))
      out.push(entry.isDirectory() ? `dir ${rel}` : `file ${rel}`)
      if (entry.isDirectory()) walk(path.join(dir, entry.name), depth + 1)
    }
  }
  walk(root, 0)
  return out
}

/**
 * The home's tree once nothing is writing to it.
 *
 * The detached gateway keeps working across the relaunch (it owns the bots),
 * so a snapshot taken while it is still installing a plugin catches scratch
 * the next session is allowed to clean up - and the comparison would call it
 * lost. Wait for the home to stop changing before comparing it.
 */
export async function settledHomeSnapshot(root, options = {}) {
  const settleMs = options.settleMs ?? 1_000
  const timeoutMs = options.timeoutMs ?? 30_000
  const deadline = Date.now() + timeoutMs
  let previous = snapshotHome(root)

  while (Date.now() < deadline) {
    await sleep(settleMs)
    const current = snapshotHome(root)
    if (current.length === previous.length && current.every((entry, index) => entry === previous[index])) {
      return current
    }
    previous = current
  }

  return previous
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** The gateway's runtime-status snapshot, or null when it is absent or unreadable. */
export function readGatewayState(hermesHome) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(hermesHome, GATEWAY_STATE_FILE), 'utf8'))

    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * What the gateway's own record says about itself: whether it is running and
 * which pid owns the home. Null when the record is not there yet.
 */
export function gatewayRunningState(hermesHome) {
  const state = readGatewayState(hermesHome)

  if (!state) {
    return null
  }

  return {
    pid: Number.isInteger(state.pid) && state.pid > 0 ? state.pid : null,
    running: state.gateway_state === 'running',
    state: typeof state.gateway_state === 'string' ? state.gateway_state : null
  }
}

/**
 * One directory, one spelling. Windows hands the same directory two names:
 * the 8.3 short form (C:\Users\RUNNER~1\...) and the long one. The gateway
 * records the long spelling (Path.resolve() expands the short name), while
 * the harness gets the short form from os.tmpdir() - so the two only compare
 * equal after the filesystem has canonicalized them.
 */
function canonicalPath(value) {
  try {
    return fs.realpathSync.native(value)
  } catch {
    return path.resolve(value)
  }
}

/**
 * True when a gateway record belongs to this home.
 *
 * The record names the home it owns, so the harness never ends a pid that
 * belongs to somebody else's gateway. Windows spells the same path in two
 * cases (the lock file lowercases it), so the comparison folds case there.
 */
function recordOwnsHome(record, hermesHome) {
  const recorded = record?.hermes_home

  if (typeof recorded !== 'string' || !recorded) {
    // A record with no home cannot be attributed to another one.
    return true
  }

  const left = canonicalPath(recorded)
  const right = canonicalPath(hermesHome)

  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * The pids the gateway wrote down for this home. The harness starts the
 * gateway, so it owns these processes and has to end them before it can
 * remove the tree they hold open.
 */
export function gatewayProcessIds(hermesHome) {
  const pids = new Set()

  for (const name of GATEWAY_PID_FILES) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(hermesHome, name), 'utf8'))
      if (Number.isInteger(parsed?.pid) && parsed.pid > 0 && recordOwnsHome(parsed, hermesHome)) {
        pids.add(parsed.pid)
      }
    } catch {
      // Absent, empty or half-written: nothing to kill for this file.
    }
  }

  return [...pids]
}

/**
 * The live health endpoint's answer. The gateway's `/api/health` is an
 * anonymous public route, so this is a real external probe — not a mock and
 * not a log line.
 */
export async function probeGatewayHealth(origin, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 5_000
  const response = await fetchImpl(`${origin}/api/health`, { signal: AbortSignal.timeout(timeoutMs) })

  return response.status
}

/**
 * The gateway's API origin, as the app's own connection descriptor names it.
 * Only a LOCAL gateway carries one, so a remote connection never passes here.
 */
export function gatewayOriginFromDescriptor(descriptor) {
  const origin = descriptor?.gatewayEndpoint?.api_origin

  return typeof origin === 'string' && origin ? origin : null
}

/**
 * End one process and everything it spawned. Windows needs taskkill (a plain
 * kill leaves the children — the gateway's own python children — holding
 * handles); POSIX gets SIGTERM first, so the gateway can release its own
 * files, and SIGKILL if it does not go.
 */
export function killProcessTree(pid, options = {}) {
  const platform = options.platform ?? process.platform
  const run = options.spawnSync ?? spawnSync
  const signal = options.kill ?? process.kill

  if (platform === 'win32') {
    return run('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }).status === 0
  }

  try {
    signal(pid, 'SIGTERM')

    return true
  } catch {
    return false
  }
}

/** True while the pid is still alive. */
export function processAlive(pid, options = {}) {
  const platform = options.platform ?? process.platform

  if (platform === 'win32') {
    // tasklist is the only liveness probe Windows has without native code.
    const result = (options.spawnSync ?? spawnSync)('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], { encoding: 'utf8' })
    const output = result.stdout?.toString() ?? ''

    return result.status === 0 && !/No tasks are running/i.test(output)
  }

  try {
    ;(options.kill ?? process.kill)(pid, 0)

    return true
  } catch (error) {
    // EPERM means the process is there and belongs to somebody else.
    return error?.code === 'EPERM'
  }
}

/**
 * Remove the sandbox, retrying with a backoff.
 *
 * A Windows file handle held by a process that is still shutting down makes
 * the first removal fail with EPERM; the tree is removed once the handle is
 * gone. The result reports what happened instead of throwing, because a
 * leftover temp directory must never fail a healthy run.
 */
export async function removeSandbox(sandbox, options = {}) {
  const rmSync = options.rmSync ?? fs.rmSync
  const attempts = options.attempts ?? 8
  const delayMs = options.delayMs ?? 500
  let error = null

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })

      return { removed: true, attempts: attempt, error: null }
    } catch (caught) {
      error = caught
      if (attempt < attempts) {
        await sleep(delayMs)
      }
    }
  }

  return { removed: false, attempts, error }
}

/**
 * End the processes the gateway wrote down for this home, then wait for them
 * to be gone. A gateway that ignores SIGTERM is killed outright.
 */
export async function stopSandboxGateway(hermesHome, options = {}) {
  const platform = options.platform ?? process.platform
  const pids = options.pids ?? gatewayProcessIds(hermesHome)
  const stopped = []

  for (const pid of pids) {
    killProcessTree(pid, { platform, kill: options.kill, spawnSync: options.spawnSync })
    stopped.push(pid)
  }

  // Give them a moment to release their handles, then make sure.
  const deadline = Date.now() + (options.timeoutMs ?? 5_000)
  while (
    Date.now() < deadline &&
    pids.some(pid => processAlive(pid, { platform, kill: options.kill, spawnSync: options.spawnSync }))
  ) {
    await sleep(100)
  }

  for (const pid of pids) {
    if (processAlive(pid, { platform, kill: options.kill, spawnSync: options.spawnSync })) {
      if (platform === 'win32') {
        killProcessTree(pid, { platform, spawnSync: options.spawnSync })
      } else {
        try {
          ;(options.kill ?? process.kill)(pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
    }
  }

  return stopped
}

export { sleep }
