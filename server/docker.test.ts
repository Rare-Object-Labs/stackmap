// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { SqliteInventoryRepository } from './repository.js'
import { DockerDiscoveryService, DockerEngineClient, DockerError } from './docker.js'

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
  Mounts: [
    { Type: 'bind', Source: '/srv/app', Destination: '/config', RW: false },
    { Type: 'volume', Source: '/var/lib/docker/secret-volume', Destination: '/cache', RW: true },
  ],
  NetworkSettings: { Networks: { frontend: {}, backend: {} } },
  Env: ['TOP_SECRET=do-not-return'],
  Labels: {
    password: 'do-not-return',
    'com.docker.compose.project': 'do-not-return',
    'com.docker.compose.depends_on': 'do-not-return',
  },
}]

describe('DockerEngineClient', () => {
  it('requests only fixed inventory endpoints and projects away secrets', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.endsWith('/info')) return json({ Name: 'engine', OperatingSystem: 'Linux', OSType: 'linux', Architecture: 'arm64', RegistryConfig: { password: 'do-not-return' } })
      if (input.endsWith('/version')) return json({ Version: '28.0.0', ApiVersion: '1.48', Secret: 'do-not-return' })
      return json(containers)
    })
    const client = new DockerEngineClient(target, fetcher)

    await expect(client.info()).resolves.toMatchObject({ name: 'engine', operatingSystem: 'Linux' })
    await expect(client.version()).resolves.toMatchObject({ version: '28.0.0' })
    const inventory = await client.containers()

    expect(fetcher.mock.calls.map(([input]) => input)).toEqual([
      'https://docker.example/info',
      'https://docker.example/version',
      'https://docker.example/containers/json?all=true',
    ])
    expect(fetcher.mock.calls[0][1]).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: { accept: 'application/json', authorization: 'Bearer server-secret' },
    })
    expect(inventory).toEqual([{
      id: 'container-1',
      names: ['/app'],
      image: 'example/app:1',
      state: 'running',
      ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }],
      mounts: [
        { type: 'bind', source: '/srv/app', destination: '/config', readWrite: false },
        { type: 'volume', source: '/var/lib/docker/secret-volume', destination: '/cache', readWrite: true },
      ],
      networks: ['backend', 'frontend'],
    }])
    expect(JSON.stringify(inventory)).not.toContain('do-not-return')
    // Direct Docker discovery projects no Compose metadata: dependency support
    // is only claimed when an explicit, verified source exists.
    expect('compose' in inventory[0]).toBe(false)
  })

  it('maps authentication, unreachable, and invalid payload failures without leaking details', async () => {
    const unauthorized = new DockerEngineClient(target, async () => new Response('{}', { status: 401 }))
    await expect(unauthorized.containers()).rejects.toMatchObject({ code: 'DOCKER_AUTH_FAILED' })

    const unreachable = new DockerEngineClient(target, async () => { throw new Error('socket detail') })
    await expect(unreachable.containers()).rejects.toMatchObject({ code: 'DOCKER_UNREACHABLE' })

    const invalid = new DockerEngineClient(target, async () => new Response('not json', { headers: { 'content-type': 'application/json' } }))
    await expect(invalid.containers()).rejects.toMatchObject({ code: 'DOCKER_INVALID_RESPONSE' })

    const oversized = new DockerEngineClient(target, async () => new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': String(11 * 1024 * 1024) } }))
    await expect(oversized.containers()).rejects.toBeInstanceOf(DockerError)
  })
})

describe('DockerDiscoveryService', () => {
  it('exposes only target id and name and previews inventory without secrets', async () => {
    const fetcher = vi.fn(async (input: string) => {
      if (input.endsWith('/info')) return json({ Name: 'engine', OperatingSystem: 'Linux', OSType: 'linux', Architecture: 'arm64' })
      if (input.endsWith('/version')) return json({ Version: '28.0.0', ApiVersion: '1.48' })
      return json(containers)
    })
    const repository = { portainerBindings: () => ({ environments: [], containers: [] }) } as unknown as SqliteInventoryRepository
    const service = new DockerDiscoveryService(
      [target],
      () => ({ revision: 0, hosts: [], services: [] }),
      repository,
      fetcher,
    )

    expect(service.status()).toEqual({ enabled: true, targets: [{ id: 'lab', name: 'Docker lab' }] })
    expect(JSON.stringify(service.status())).not.toContain('server-secret')
    expect(JSON.stringify(service.status())).not.toContain('docker.example')

    const preview = await service.preview('lab')

    expect(preview.hosts).toHaveLength(1)
    expect(preview.services).toHaveLength(1)
    expect(preview.services[0]).toMatchObject({
      containerName: 'app',
      dockerImage: 'example/app:1',
      network: '',
      ports: [{ hostPort: 8080, containerPort: 80, protocol: 'tcp' }],
      paths: [{ hostPath: '/srv/app', containerPath: '/config', purpose: 'Configuration', readOnly: true }],
    })
    expect(JSON.stringify(preview)).not.toContain('do-not-return')
    expect(JSON.stringify(preview)).not.toContain('TOP_SECRET')
    expect(fetcher.mock.calls.map(([input]) => input)).toEqual([
      'https://docker.example/info',
      'https://docker.example/version',
      'https://docker.example/containers/json?all=true',
    ])
    service.clear()
  })

  it('rejects unknown targets before contacting an endpoint', async () => {
    const fetcher = vi.fn(async () => json({}))
    const repository = {} as SqliteInventoryRepository
    const service = new DockerDiscoveryService([target], () => ({ revision: 0, hosts: [], services: [] }), repository, fetcher)
    await expect(service.preview('unknown')).rejects.toMatchObject({ code: 'DOCKER_TARGET_INVALID' })
    expect(fetcher).not.toHaveBeenCalled()
  })
})
