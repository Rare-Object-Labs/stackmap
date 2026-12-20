// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from './app.js'
import { openDatabase } from './database.js'

const apps: Awaited<ReturnType<typeof buildApp>>[] = []
afterEach(async () => { for (const app of apps.splice(0)) await app.close() })

const origin = 'https://portainer.example'
const token = 'server-side-read-only-token'

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

function fetcher(fail = false) {
  return vi.fn(async (url: string) => {
    if (fail) return json({ message: 'unauthorized' }, 401)
    if (url.endsWith('/api/endpoints')) return json([{ Id: 1, Name: 'OMV', ContainerEngine: 'docker', PublicURL: origin }])
    if (url.endsWith('/docker/info')) return json({ Name: 'OMV', OperatingSystem: 'Linux', OSType: 'linux', Architecture: 'amd64' })
    if (url.endsWith('/docker/version')) return json({ Version: '28.0.0', ApiVersion: '1.48' })
    return json([{
      Id: 'container-1', Names: ['/web'], Image: 'nginx:1', State: 'running',
      Ports: [{ PrivatePort: 80, PublicPort: 8080, Type: 'tcp', IP: '0.0.0.0' }],
      Mounts: [{ Type: 'bind', Source: '/srv/web', Destination: '/config', RW: true }],
      NetworkSettings: { Networks: { bridge: {} } },
      Env: ['TOP_SECRET=do-not-return'], Labels: { password: 'do-not-return' },
    }])
  })
}

async function app(options: Parameters<typeof buildApp>[0]) {
  const instance = await buildApp(options)
  apps.push(instance)
  return instance
}

describe('Portainer reconciliation API', () => {
  it('is absent without sync configuration', async () => {
    const instance = await app({ database: openDatabase(':memory:'), staticRoot: 'missing' })
    expect((await instance.inject('/api/v1/portainer/sync/status')).json()).toEqual({
      data: { enabled: false, running: false, intervalMs: 0, lastError: '', consecutiveFailures: 0, backoffMs: 0, summary: {} },
    })
    expect((await instance.inject({ method: 'POST', url: '/api/v1/portainer/sync', payload: {} })).statusCode).toBe(404)
  })

  it('runs an explicit sync with the server-side token and never returns it', async () => {
    const instance = await app({
      database: openDatabase(':memory:'),
      staticRoot: 'missing',
      portainerUrl: origin,
      portainerToken: token,
      portainerSyncEnabled: true,
      portainerFetcher: fetcher(),
    })

    const status = await instance.inject('/api/v1/portainer/sync/status')
    expect(status.json().data).toMatchObject({ enabled: true, running: false, intervalMs: 300_000 })
    expect(status.body).not.toContain(token)

    const synced = await instance.inject({ method: 'POST', url: '/api/v1/portainer/sync', payload: {} })
    expect(synced.statusCode).toBe(200)
    expect(synced.json().data.running).toBe(false)
    expect(synced.json().data.summary).toMatchObject({ createdHosts: 1, createdServices: 1 })
    expect(synced.body).not.toContain(token)
    expect((await instance.inject('/api/v1/services')).json().data).toHaveLength(1)
    expect((await instance.inject('/api/v1/services')).json().data[0]).toMatchObject({
      containerName: 'web',
      ports: [{ hostPort: 8080, containerPort: 80, protocol: 'tcp' }],
      paths: [{ hostPath: '/srv/web', containerPath: '/config' }],
    })
    expect((await instance.inject('/api/v1/services')).json().data[0].notes).toBe('')

    const repeated = await instance.inject({ method: 'POST', url: '/api/v1/portainer/sync', payload: {} })
    expect(repeated.statusCode).toBe(200)
    expect(repeated.json().data.summary).toMatchObject({ createdServices: 0, updatedServices: 0, unchangedServices: 1 })
    expect((await instance.inject('/api/v1/services')).json().data).toHaveLength(1)

    expect((await instance.inject({ method: 'POST', url: '/api/v1/portainer/sync', payload: { extra: true } })).statusCode).toBe(400)
  })

  it('records a sanitized failure and backoff without changing inventory', async () => {
    const instance = await app({
      database: openDatabase(':memory:'),
      staticRoot: 'missing',
      portainerUrl: origin,
      portainerToken: token,
      portainerSyncEnabled: true,
      portainerFetcher: fetcher(true),
    })

    const failed = await instance.inject({ method: 'POST', url: '/api/v1/portainer/sync', payload: {} })
    expect(failed.statusCode).toBe(502)
    expect(failed.body).not.toContain(token)
    expect((await instance.inject('/api/v1/services')).json().data).toEqual([])
    const status = (await instance.inject('/api/v1/portainer/sync/status')).json().data
    expect(status.consecutiveFailures).toBe(1)
    expect(status.lastError).toBeTruthy()
    expect(status.backoffMs).toBeGreaterThan(0)
  })
})
