// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from './app.js'
import { openDatabase } from './database.js'

const apps: Awaited<ReturnType<typeof buildApp>>[] = []
afterEach(async () => { for (const app of apps.splice(0)) await app.close() })

const target = { id: 'lab', name: 'Docker lab', url: 'https://docker.example', token: 'server-secret' }

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

const containers = [{
  Id: 'container-1',
  Names: ['/app'],
  Image: 'example/app:1',
  State: 'running',
  Ports: [{ PrivatePort: 80, PublicPort: 8080, Type: 'tcp', IP: '0.0.0.0' }],
  Mounts: [{ Type: 'bind', Source: '/srv/app', Destination: '/config', RW: false }],
  NetworkSettings: { Networks: { frontend: {} } },
  Env: ['TOP_SECRET=do-not-return'],
  Labels: { password: 'do-not-return' },
}]

function discoveryFetcher() {
  return vi.fn(async (input: string) => {
    if (input.endsWith('/info')) return json({ Name: 'engine', OperatingSystem: 'Linux', OSType: 'linux', Architecture: 'arm64' })
    if (input.endsWith('/version')) return json({ Version: '28.0.0', ApiVersion: '1.48' })
    return json(containers)
  })
}

async function app(options: { dockerFetcher?: ReturnType<typeof discoveryFetcher> } = {}) {
  const instance = await buildApp({
    database: openDatabase(':memory:'),
    staticRoot: 'missing',
    dockerTargets: [target],
    dockerFetcher: options.dockerFetcher ?? discoveryFetcher(),
  })
  apps.push(instance)
  return instance
}

describe('Docker discovery API', () => {
  it('is disabled without configured targets and exposes no preview route', async () => {
    const instance = await buildApp({ database: openDatabase(':memory:'), staticRoot: 'missing' })
    apps.push(instance)

    expect((await instance.inject('/api/v1/docker/status')).json()).toEqual({ data: { enabled: false, targets: [] } })
    expect((await instance.inject({ method: 'POST', url: '/api/v1/docker/previews', payload: { targetId: 'lab' } })).statusCode).toBe(404)
    expect((await instance.inject({ method: 'POST', url: '/api/v1/docker/imports', payload: {} })).statusCode).toBe(404)
  })

  it('exposes only configured target names and previews without secrets or inventory mutation', async () => {
    const instance = await app()

    const status = await instance.inject('/api/v1/docker/status')
    expect(status.json()).toEqual({ data: { enabled: true, targets: [{ id: 'lab', name: 'Docker lab' }] } })
    expect(status.body).not.toContain('server-secret')
    expect(status.body).not.toContain('docker.example')

    const preview = await instance.inject({ method: 'POST', url: '/api/v1/docker/previews', payload: { targetId: 'lab' } })
    expect(preview.statusCode).toBe(200)
    expect(preview.body).not.toContain('TOP_SECRET')
    expect(preview.body).not.toContain('do-not-return')
    expect(preview.body).not.toContain('server-secret')
    expect(preview.json().data.services[0]).toMatchObject({
      containerName: 'app',
      dockerImage: 'example/app:1',
      ports: [{ hostPort: 8080, containerPort: 80, protocol: 'tcp' }],
      paths: [{ hostPath: '/srv/app', containerPath: '/config', purpose: 'Configuration', readOnly: true }],
    })
    expect((await instance.inject('/api/v1/services')).json().data).toEqual([])
  })

  it('imports the reviewed selection once and rejects validation and unknown targets', async () => {
    const instance = await app()

    expect((await instance.inject({ method: 'POST', url: '/api/v1/docker/previews', payload: {} })).statusCode).toBe(400)
    expect((await instance.inject({ method: 'POST', url: '/api/v1/docker/previews', payload: { targetId: 'missing' } })).statusCode).toBe(400)
    expect((await instance.inject({ method: 'POST', url: '/api/v1/docker/previews', payload: { targetId: 'lab', extra: true } })).statusCode).toBe(400)

    const preview = (await instance.inject({ method: 'POST', url: '/api/v1/docker/previews', payload: { targetId: 'lab' } })).json().data
    const selected = preview.services.map((service: Record<string, unknown>) => ({ ...service, ports: [], paths: [] }))

    const tampered = await instance.inject({
      method: 'POST', url: '/api/v1/docker/imports',
      payload: { previewToken: preview.previewToken, expectedInventoryRevision: preview.expectedInventoryRevision, selectedServices: [{ ...selected[0], containerId: 'tampered' }], acknowledged: true },
    })
    expect(tampered.statusCode).toBe(400)

    const imported = await instance.inject({
      method: 'POST', url: '/api/v1/docker/imports',
      payload: { previewToken: preview.previewToken, expectedInventoryRevision: preview.expectedInventoryRevision, selectedServices: selected, acknowledged: true },
    })
    expect(imported.statusCode).toBe(200)
    expect((await instance.inject('/api/v1/services')).json().data).toHaveLength(1)

    const repeated = await instance.inject({
      method: 'POST', url: '/api/v1/docker/imports',
      payload: { previewToken: preview.previewToken, expectedInventoryRevision: preview.expectedInventoryRevision, selectedServices: selected, acknowledged: true },
    })
    expect(repeated.statusCode).toBe(409)
    expect(repeated.json().error).toMatchObject({ code: 'DOCKER_PREVIEW_INVALID' })
  })

  it('maps upstream authentication failures and cancels previews', async () => {
    const instance = await app({ dockerFetcher: vi.fn(async () => json({ message: 'denied' }, 401)) })

    const failure = await instance.inject({ method: 'POST', url: '/api/v1/docker/previews', payload: { targetId: 'lab' } })
    expect(failure.statusCode).toBe(401)
    expect(failure.json().error).toMatchObject({ code: 'DOCKER_AUTH_FAILED' })
    expect(failure.body).not.toContain('server-secret')

    const fetcher = discoveryFetcher()
    const healthy = await app({ dockerFetcher: fetcher })
    const preview = (await healthy.inject({ method: 'POST', url: '/api/v1/docker/previews', payload: { targetId: 'lab' } })).json().data
    expect((await healthy.inject({ method: 'DELETE', url: `/api/v1/docker/previews/${encodeURIComponent(preview.previewToken)}` })).json()).toEqual({ data: null })
    expect((await healthy.inject({
      method: 'POST', url: '/api/v1/docker/imports',
      payload: { previewToken: preview.previewToken, expectedInventoryRevision: preview.expectedInventoryRevision, selectedServices: preview.services, acknowledged: true },
    })).statusCode).toBe(409)
  })
})
