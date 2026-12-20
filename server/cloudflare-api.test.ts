// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { openDatabase, type StackMapDatabase } from './database.js'
import { SqliteInventoryRepository } from './repository.js'

const databases: StackMapDatabase[] = []
const apps: Awaited<ReturnType<typeof buildApp>>[] = []
afterEach(async () => {
  // buildApp registers database shutdown on close.
  for (const app of apps.splice(0)) await app.close()
  databases.splice(0)
})

const timestamp = '2026-12-17T00:00:00.000Z'
const freshCapturedAt = () => new Date(Date.now() - 60 * 60 * 1000).toISOString()

function seed() {
  const database = openDatabase(':memory:')
  databases.push(database)
  const repository = new SqliteInventoryRepository(database.connection)
  repository.createHost({
    id: 'host-one', name: 'origin-one', type: 'nas', ipAddress: '192.0.2.10',
    operatingSystem: 'Linux', notes: '', createdAt: timestamp, updatedAt: timestamp,
  })
  repository.createService({
    id: 'service-one', name: 'Media app', containerName: 'media-app', dockerImage: 'example/media:1',
    description: '', applicationUrl: '', status: 'active', hostId: 'host-one', internalUrl: '',
    ports: [{ id: 'port-one', hostPort: 8080, containerPort: 80, protocol: 'tcp', description: '' }],
    paths: [], network: 'bridge', exposure: 'unknown', dependencyIds: [], notes: '',
    createdAt: timestamp, updatedAt: timestamp,
  })
  repository.createService({
    id: 'service-two', name: 'Manual app', containerName: 'manual-app', dockerImage: 'example/manual:1',
    description: '', applicationUrl: 'https://manual.example.test', status: 'active', hostId: 'host-one', internalUrl: '',
    ports: [{ id: 'port-two', hostPort: 9090, containerPort: 90, protocol: 'tcp', description: '' }],
    paths: [], network: 'bridge', exposure: 'public', dependencyIds: [], notes: '',
    createdAt: timestamp, updatedAt: timestamp,
  })
  return { database, repository }
}

function snapshot(routes: unknown[], at = freshCapturedAt()) {
  return { accountId: 'account-1', source: 'verified-export', capturedAt: at, routes }
}

const twoRoutes = snapshot([
  { hostname: 'app.example.test', originHost: '192.0.2.10', originPort: 8080, accessConfigured: true },
  { hostname: 'manual.example.test', originHost: '192.0.2.10', originPort: 9090 },
])

async function app(database: StackMapDatabase) {
  const instance = await buildApp({ database, staticRoot: 'missing' })
  apps.push(instance)
  return instance
}

describe('Cloudflare snapshot reconciliation API', () => {
  it('previews, applies atomically, and rejects a reused preview', async () => {
    const { database, repository } = seed()
    const instance = await app(database)
    const revision = repository.inventoryRevision()

    const preview = await instance.inject({
      method: 'POST', url: '/api/v1/cloudflare/snapshot/preview', payload: { snapshot: twoRoutes },
    })
    expect(preview.statusCode).toBe(200)
    const data = preview.json().data
    expect(data.expectedInventoryRevision).toBe(revision)
    expect(data.summary).toMatchObject({ routes: 2, matchedRoutes: 2, updates: 1, manualPreserved: 1 })
    expect(data.records.find((record: { serviceId: string }) => record.serviceId === 'service-two')).toMatchObject({
      decision: 'manual-preserved',
      after: { applicationUrl: 'https://manual.example.test', exposure: 'public' },
    })
    expect(data.snapshot).toMatchObject({ accountId: 'account-1', capturedAt: twoRoutes.capturedAt })
    expect(data.snapshot.freshness.state).toBe('fresh')

    const applied = await instance.inject({
      method: 'POST', url: '/api/v1/cloudflare/snapshot/apply',
      payload: { previewToken: data.previewToken, expectedInventoryRevision: revision },
    })
    expect(applied.statusCode).toBe(200)
    expect(applied.json().data).toMatchObject({ applied: 1 })
    const one = repository.getService('service-one')!
    expect(one).toMatchObject({ applicationUrl: 'https://app.example.test', exposure: 'reverse-proxy' })
    const two = repository.getService('service-two')!
    expect(two).toMatchObject({ applicationUrl: 'https://manual.example.test', exposure: 'public' })
    expect(repository.inventoryRevision()).toBe(revision + 1)

    const reused = await instance.inject({
      method: 'POST', url: '/api/v1/cloudflare/snapshot/apply',
      payload: { previewToken: data.previewToken, expectedInventoryRevision: revision + 1 },
    })
    expect(reused.statusCode).toBe(409)
    expect(reused.json().error.code).toBe('CLOUDFLARE_PREVIEW_INVALID')
  })

  it('rejects a stale snapshot at apply but still previews it with explicit freshness', async () => {
    const { database, repository } = seed()
    const instance = await app(database)
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
    const preview = await instance.inject({
      method: 'POST', url: '/api/v1/cloudflare/snapshot/preview',
      payload: { snapshot: snapshot([{ hostname: 'app.example.test', originHost: '192.0.2.10', originPort: 8080 }], old) },
    })
    expect(preview.statusCode).toBe(200)
    expect(preview.json().data.snapshot.freshness.state).toBe('stale')
    const applied = await instance.inject({
      method: 'POST', url: '/api/v1/cloudflare/snapshot/apply',
      payload: { previewToken: preview.json().data.previewToken, expectedInventoryRevision: repository.inventoryRevision() },
    })
    expect(applied.statusCode).toBe(409)
    expect(applied.json().error.code).toBe('CLOUDFLARE_SNAPSHOT_STALE')
  })

  it('fails closed on a stale inventory or a service edited after preview', async () => {
    const { database, repository } = seed()
    const instance = await app(database)
    const revision = repository.inventoryRevision()
    const preview = await instance.inject({
      method: 'POST', url: '/api/v1/cloudflare/snapshot/preview', payload: { snapshot: twoRoutes },
    })
    const token = preview.json().data.previewToken

    const wrongRevision = await instance.inject({
      method: 'POST', url: '/api/v1/cloudflare/snapshot/apply',
      payload: { previewToken: token, expectedInventoryRevision: revision + 1 },
    })
    expect(wrongRevision.statusCode).toBe(409)
    expect(wrongRevision.json().error.code).toBe('CLOUDFLARE_PREVIEW_INVALID')

    // Edit the second matched service after preview: the whole apply must roll back.
    const two = repository.getService('service-two')!
    const { revision: twoRevision, ...record } = two
    repository.updateService({ ...record, notes: 'manual edit' }, twoRevision)

    const conflicted = await instance.inject({
      method: 'POST', url: '/api/v1/cloudflare/snapshot/apply',
      payload: { previewToken: token, expectedInventoryRevision: revision },
    })
    expect(conflicted.statusCode).toBe(409)
    expect(repository.getService('service-one')).toMatchObject({ applicationUrl: '', exposure: 'unknown' })
  })

  it('applies one grouped update for a service reached by several routes', async () => {
    const { database, repository } = seed()
    const instance = await app(database)
    const preview = await instance.inject({
      method: 'POST',
      url: '/api/v1/cloudflare/snapshot/preview',
      payload: {
        snapshot: snapshot([
          { hostname: 'one.example.test', originHost: '192.0.2.10', originPort: 8080 },
          { hostname: 'two.example.test', originHost: '192.0.2.10', originPort: 8080 },
        ]),
      },
    })
    const data = preview.json().data
    expect(data.updates).toHaveLength(1)
    expect(data.updates[0]).toMatchObject({ serviceId: 'service-one', changes: ['exposure'], routes: ['one.example.test', 'two.example.test'] })
    expect(data.records.every((record: { after: { applicationUrl: string } }) => record.after.applicationUrl === '')).toBe(true)

    const applied = await instance.inject({
      method: 'POST',
      url: '/api/v1/cloudflare/snapshot/apply',
      payload: { previewToken: data.previewToken, expectedInventoryRevision: data.expectedInventoryRevision },
    })
    expect(applied.statusCode).toBe(200)
    expect(applied.json().data.applied).toBe(1)
    expect(repository.getService('service-one')).toMatchObject({ applicationUrl: '', exposure: 'reverse-proxy' })
  })

  it('keeps the existing request-trust gates on the new endpoints', async () => {
    const { database } = seed()
    const instance = await app(database)
    const crossOrigin = await instance.inject({
      method: 'POST',
      url: '/api/v1/cloudflare/snapshot/preview',
      headers: { origin: 'https://evil.example' },
      payload: { snapshot: twoRoutes },
    })
    expect(crossOrigin.statusCode).toBe(200)
    expect(crossOrigin.headers['access-control-allow-origin']).toBeUndefined()
    expect(crossOrigin.headers['access-control-allow-credentials']).toBeUndefined()

    const wrongType = await instance.inject({
      method: 'POST',
      url: '/api/v1/cloudflare/snapshot/preview',
      headers: { 'content-type': 'text/plain' },
      payload: 'not-json',
    })
    expect(wrongType.statusCode).toBe(400)
    expect(wrongType.headers['access-control-allow-origin']).toBeUndefined()

    expect((await instance.inject('/api/v1/cloudflare/snapshot/preview')).statusCode).toBe(404)
    expect((await instance.inject('/api/v1/cloudflare/snapshot/apply')).statusCode).toBe(404)
  })

  it('rejects invalid snapshots and request bodies without mutation', async () => {
    const { database, repository } = seed()
    const instance = await app(database)
    const before = repository.inventoryRevision()
    for (const payload of [
      { snapshot: { capturedAt: freshCapturedAt(), routes: [{ hostname: 'app.example.test', originHost: '192.0.2.10', originPort: 8080, token: 'secret' }] } },
      { snapshot: { capturedAt: 'bad', routes: [] } },
      { snapshot: twoRoutes, extra: true },
      {},
    ]) {
      const response = await instance.inject({ method: 'POST', url: '/api/v1/cloudflare/snapshot/preview', payload })
      expect(response.statusCode).toBe(400)
      expect(response.json().error.code).toBe('CLOUDFLARE_SNAPSHOT_INVALID')
    }
    expect(repository.inventoryRevision()).toBe(before)
  })
})
