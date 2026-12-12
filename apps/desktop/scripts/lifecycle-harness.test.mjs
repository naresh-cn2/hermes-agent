import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { expect, it, vi } from 'vitest'

import {
  gatewayOriginFromDescriptor,
  gatewayProcessIds,
  gatewayRunningState,
  isTransientEntry,
  probeGatewayHealth,
  readGatewayState,
  removeSandbox,
  settledHomeSnapshot,
  snapshotHome,
  stopSandboxGateway
} from './lifecycle-harness.mjs'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openverse-lifecycle-'))
}

/**
 * A second name for the same directory.
 *
 * The CI sandbox arrives as the 8.3 short name (C:\\Users\\RUNNER~1\\...) while
 * the gateway records the long spelling - two names for ONE directory. A
 * junction (Windows) or a symlink (POSIX) is the same situation, and it needs
 * no privileges on Windows.
 */
function aliasFor(home) {
  const alias = path.join(path.dirname(home), `alias-${path.basename(home)}`)

  try {
    fs.symlinkSync(home, alias, process.platform === 'win32' ? 'junction' : 'dir')

    return alias
  } catch {
    return null
  }
}

it('reads the gateway\'s own running state', () => {
  const home = tempHome()
  try {
    expect(gatewayRunningState(home)).toBeNull()

    fs.writeFileSync(
      path.join(home, 'gateway_state.json'),
      JSON.stringify({ pid: 4321, gateway_state: 'running', kind: 'hermes-gateway' })
    )

    expect(gatewayRunningState(home)).toEqual({ pid: 4321, running: true, state: 'running' })
    expect(readGatewayState(home)).toMatchObject({ pid: 4321 })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('does not call a gateway that is not running ready', () => {
  const home = tempHome()
  try {
    fs.writeFileSync(path.join(home, 'gateway_state.json'), JSON.stringify({ pid: 1, gateway_state: 'draining' }))
    expect(gatewayRunningState(home)).toEqual({ pid: 1, running: false, state: 'draining' })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('collects the gateway pid from every file the gateway wrote it to', () => {
  const home = tempHome()
  try {
    fs.writeFileSync(path.join(home, 'gateway_state.json'), JSON.stringify({ pid: 99 }))
    fs.writeFileSync(path.join(home, 'gateway.pid'), JSON.stringify({ pid: 99 }))
    fs.writeFileSync(path.join(home, 'gateway.lock'), JSON.stringify({ pid: 99, start_time: 1 }))

    expect(gatewayProcessIds(home)).toEqual([99])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('never ends a pid that belongs to another home', () => {
  const home = tempHome()
  try {
    // A record that names a different home is not the harness's gateway, and
    // its pid may have been recycled by an unrelated process.
    fs.writeFileSync(
      path.join(home, 'gateway_state.json'),
      JSON.stringify({ pid: 99, hermes_home: path.join(os.tmpdir(), 'someone-elses-home') })
    )
    fs.writeFileSync(path.join(home, 'gateway.pid'), JSON.stringify({ pid: 99, hermes_home: home }))

    expect(gatewayProcessIds(home)).toEqual([99])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('accepts the gateway record when the home is spelled two ways', () => {
  const home = tempHome()
  const alias = aliasFor(home)
  try {
    // The gateway records the canonical spelling of the home; the harness may
    // hold another one. They are ONE directory, so the harness must still find
    // the pid - otherwise the teardown leaves the gateway holding the tree and
    // the removal fails with EPERM.
    const spellings = new Set([home, fs.realpathSync.native(home)])

    if (alias) {
      spellings.add(alias)
    }

    for (const spelling of spellings) {
      fs.writeFileSync(
        path.join(home, 'gateway_state.json'),
        JSON.stringify({ pid: 4242, hermes_home: spelling })
      )

      expect(gatewayProcessIds(home)).toEqual([4242])
    }
  } finally {
    if (alias) {
      fs.rmSync(alias, { recursive: true, force: true })
    }
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('knows the scratch a healthy later session cleans up', () => {
  // Transient scratch is not loss: the later session rotates these away.
  for (const name of [
    'config.yaml.tmp',
    'owner.lock',
    'download.part',
    'config.yaml.good.20261212-114625',
    'config.yaml.corrupt.20261212-114632',
    'default-plugins.installing-qqbot',
    'default-plugins.pass',
    '.install-7d_hpacl',
    '.install_id-3f2a',
    'owned-t6ia6u7w',
    '.reaping-owned-t6ia6u7w'
  ]) {
    expect(isTransientEntry(name), name).toBe(true)
  }

  // Real state is never scratch.
  for (const name of [
    'config.yaml',
    '.install_method',
    'sessions.db',
    'profiles',
    'gateway_state.json',
    'owned-by-a-plugin'
  ]) {
    expect(isTransientEntry(name), name).toBe(false)
  }
})

it('takes the gateway origin from the app\'s own connection descriptor', () => {
  // A remote connection carries no gatewayEndpoint, so it can never pass for
  // the local gateway the readiness check needs.
  expect(gatewayOriginFromDescriptor({ baseUrl: 'https://remote.example' })).toBeNull()
  expect(gatewayOriginFromDescriptor({ gatewayEndpoint: { api_origin: 'http://127.0.0.1:8642' } }))
    .toBe('http://127.0.0.1:8642')
})

it('lists the home without the scratch', () => {
  const home = tempHome()
  try {
    fs.mkdirSync(path.join(home, 'profiles'))
    fs.writeFileSync(path.join(home, 'config.yaml'), 'x')
    fs.writeFileSync(path.join(home, 'gateway_state.json'), '{}')
    fs.writeFileSync(path.join(home, 'config.yaml.good.20261212-114625'), 'x')
    fs.mkdirSync(path.join(home, '.install-abc'))

    const entries = snapshotHome(home)

    expect(entries).toContain('file config.yaml')
    expect(entries).toContain('file gateway_state.json')
    expect(entries).toContain('dir profiles')
    expect(entries.some(entry => entry.includes('good.20261212'))).toBe(false)
    expect(entries.some(entry => entry.includes('.install-abc'))).toBe(false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('leaves the daemon-owned plugin tree out of the comparison', () => {
  const home = tempHome()
  try {
    // The gateway installs, upgrades and removes plugins on its own schedule.
    // A plugin appearing or disappearing between two snapshots is the daemon
    // working, not the app losing state.
    fs.mkdirSync(path.join(home, 'plugins', 'qqbot'), { recursive: true })
    fs.writeFileSync(path.join(home, 'plugins', 'qqbot', 'plugin.yaml'), 'x')
    fs.writeFileSync(path.join(home, 'sessions.db'), 'x')

    const entries = snapshotHome(home)

    expect(entries).toContain('file sessions.db')
    expect(entries.some(entry => entry.includes('qqbot'))).toBe(false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('waits for the home to stop changing before reading it', async () => {
  const home = tempHome()
  try {
    fs.writeFileSync(path.join(home, 'config.yaml'), 'x')

    // A daemon that is still working: the scratch it leaves behind must not
    // be read as state, and the snapshot must not be taken mid-write.
    const scratch = path.join(home, 'config.yaml.good.20261212-114625')
    fs.writeFileSync(scratch, 'x')
    setTimeout(() => fs.rmSync(scratch, { force: true }), 10)

    const entries = await settledHomeSnapshot(home, { settleMs: 25, timeoutMs: 5_000 })

    expect(entries).toContain('file config.yaml')
    expect(entries.some(entry => entry.includes('good.20261212'))).toBe(false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('probes the live health endpoint', async () => {
  const fetchImpl = vi.fn(async () => ({ status: 200 }))
  await expect(probeGatewayHealth('http://127.0.0.1:8642', { fetchImpl })).resolves.toBe(200)
  expect(fetchImpl).toHaveBeenCalledWith(
    'http://127.0.0.1:8642/api/health',
    expect.objectContaining({ signal: expect.anything() })
  )
})

it('retries the removal while a handle is still open, and reports success', async () => {
  // The Windows teardown failure: the first removal hits EPERM because the
  // detached gateway still holds a file under the tree.
  const rmSync = vi.fn()
    .mockImplementationOnce(() => {
      const error = new Error('EPERM: operation not permitted, unlink')

      error.code = 'EPERM'
      throw error
    })
    .mockImplementationOnce(() => undefined)

  const result = await removeSandbox('/sandbox', { rmSync, delayMs: 1 })

  expect(result.removed).toBe(true)
  expect(result.attempts).toBe(2)
  expect(rmSync).toHaveBeenCalledTimes(2)
  expect(rmSync.mock.calls[0][1]).toMatchObject({ recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
})

it('never throws when the sandbox cannot be removed', async () => {
  // A leftover temp directory must not fail a healthy run.
  const rmSync = vi.fn(() => {
    throw new Error('EPERM: operation not permitted')
  })

  const result = await removeSandbox('/sandbox', { rmSync, attempts: 3, delayMs: 1 })

  expect(result.removed).toBe(false)
  expect(result.attempts).toBe(3)
  expect(result.error).toBeInstanceOf(Error)
})

it('ends the gateway processes before the tree is removed', async () => {
  const home = tempHome()
  const killed = []
  try {
    fs.writeFileSync(path.join(home, 'gateway_state.json'), JSON.stringify({ pid: 777, gateway_state: 'running' }))

    const stopped = await stopSandboxGateway(home, {
      platform: 'linux',
      pids: [777],
      kill: (pid, signal) => {
        killed.push(`${pid}:${signal}`)
        return true
      },
      spawnSync: vi.fn(() => ({ status: 0, stdout: '' })),
      timeoutMs: 10
    })

    expect(stopped).toEqual([777])
    expect(killed[0]).toBe('777:SIGTERM')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it('kills the whole tree on Windows, where a plain kill leaves the children', async () => {
  const home = tempHome()
  const run = vi.fn(command =>
    command === 'tasklist'
      ? { status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.' }
      : { status: 0, stdout: '' }
  )
  try {
    fs.writeFileSync(path.join(home, 'gateway_state.json'), JSON.stringify({ pid: 777, gateway_state: 'running' }))

    await stopSandboxGateway(home, { platform: 'win32', pids: [777], spawnSync: run, timeoutMs: 10 })

    expect(run).toHaveBeenCalledWith('taskkill', ['/PID', '777', '/T', '/F'], { stdio: 'ignore' })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
