import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { expect, it, vi } from 'vitest'

import {
  gatewayOriginFromDescriptor,
  gatewayProcessIds,
  gatewayRunningState,
  probeGatewayHealth,
  readGatewayState,
  removeSandbox,
  stopSandboxGateway
} from './lifecycle-harness.mjs'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openverse-lifecycle-'))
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

it('takes the gateway origin from the app\'s own connection descriptor', () => {
  // A remote connection carries no gatewayEndpoint, so it can never pass for
  // the local gateway the readiness check needs.
  expect(gatewayOriginFromDescriptor({ baseUrl: 'https://remote.example' })).toBeNull()
  expect(gatewayOriginFromDescriptor({ gatewayEndpoint: { api_origin: 'http://127.0.0.1:8642' } }))
    .toBe('http://127.0.0.1:8642')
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
