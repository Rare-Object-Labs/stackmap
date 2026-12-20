// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  CloudflarePreviewStore,
  CloudflareSnapshotStaleError,
  CloudflareSnapshotValidationError,
  parseCloudflareSnapshot,
  planCloudflareSnapshot,
  snapshotFreshness,
} from './cloudflare-snapshot.js'
import type { InventoryHost, InventoryService } from './inventory.js'
import type { InventorySnapshot } from './repository.js'

const capturedAt = '2026-12-17T00:00:00.000Z'
const now = Date.parse('2026-12-17T01:00:00.000Z')

function host(overrides: Partial<InventoryHost> = {}): InventoryHost {
  return {
    id: 'host-one',
    name: 'origin-one',
    type: 'nas',
    ipAddress: '192.0.2.10',
    operatingSystem: 'Linux',
    notes: '',
    revision: 1,
    createdAt: capturedAt,
    updatedAt: capturedAt,
    ...overrides,
  }
}

function service(overrides: Partial<InventoryService> = {}): InventoryService {
  return {
    id: 'service-one',
    name: 'Media app',
    containerName: 'media-app',
    dockerImage: 'example/media:1',
    description: '',
    applicationUrl: '',
    status: 'active',
    hostId: 'host-one',
    internalUrl: '',
    ports: [{ id: 'port-one', hostPort: 8080, containerPort: 80, protocol: 'tcp', description: '' }],
    paths: [],
    network: 'bridge',
    exposure: 'unknown',
    dependencyIds: [],
    notes: '',
    revision: 1,
    createdAt: capturedAt,
    updatedAt: capturedAt,
    ...overrides,
  }
}

function snapshot(routes: unknown[]) {
  return { accountId: 'account-1', source: 'verified-export', capturedAt, routes }
}

function inventory(services: InventoryService[], hosts: InventoryHost[] = [host()]): InventorySnapshot {
  return { revision: 7, hosts, services }
}

describe('Cloudflare route snapshot validation', () => {
  it('accepts a bounded snapshot and normalizes the timestamp', () => {
    expect(parseCloudflareSnapshot(snapshot([
      { hostname: 'App.Example.Test', originHost: '192.0.2.10', originPort: 8080, accessConfigured: true },
    ]))).toEqual({
      accountId: 'account-1',
      source: 'verified-export',
      capturedAt,
      routes: [{ hostname: 'app.example.test', originHost: '192.0.2.10', originPort: 8080, accessConfigured: true }],
    })
  })

  it.each([
    ['unknown top-level key', { ...snapshot([]), token: 'secret' }],
    ['wildcard hostname', snapshot([{ hostname: '*.example.test', originHost: '192.0.2.10', originPort: 80 }])],
    ['origin with scheme', snapshot([{ hostname: 'app.example.test', originHost: 'http://192.0.2.10', originPort: 80 }])],
    ['port out of range', snapshot([{ hostname: 'app.example.test', originHost: '192.0.2.10', originPort: 70000 }])],
    ['missing origin port', snapshot([{ hostname: 'app.example.test', originHost: '192.0.2.10' }])],
    ['non-boolean access', snapshot([{ hostname: 'app.example.test', originHost: '192.0.2.10', originPort: 80, accessConfigured: 'yes' }])],
    ['invalid capturedAt', { ...snapshot([]), capturedAt: 'not-a-date' }],
    ['too many routes', snapshot(Array.from({ length: 1001 }, (_, index) => ({ hostname: `app${index}.example.test`, originHost: '192.0.2.10', originPort: 80 })))],
  ])('rejects %s', (_label, value) => {
    expect(() => parseCloudflareSnapshot(value)).toThrow(CloudflareSnapshotValidationError)
  })

  it('marks freshness clearly and rejects a future capture time', () => {
    const parsed = parseCloudflareSnapshot(snapshot([]))
    expect(snapshotFreshness(parsed, now)).toMatchObject({ state: 'fresh', capturedAt, maxAgeSeconds: 86_400 })
    expect(snapshotFreshness(parsed, now + 25 * 60 * 60 * 1000)).toMatchObject({ state: 'stale' })
    expect(() => snapshotFreshness(parsed, Date.parse('2026-12-16T00:00:00.000Z'))).toThrow(CloudflareSnapshotValidationError)
  })
})

describe('Cloudflare route snapshot planning', () => {
  const services = [
    service(),
    service({
      id: 'service-manual',
      name: 'Manual app',
      containerName: 'manual-app',
      applicationUrl: 'https://manual.example.test',
      exposure: 'public',
      ports: [{ id: 'port-manual', hostPort: 9090, containerPort: 90, protocol: 'tcp', description: '' }],
      revision: 2,
    }),
    service({
      id: 'service-proxy',
      name: 'Proxy app',
      containerName: 'proxy-app',
      exposure: 'reverse-proxy',
      ports: [{ id: 'port-proxy', hostPort: 7070, containerPort: 70, protocol: 'tcp', description: '' }],
    }),
    service({ id: 'service-duplicate-a', name: 'Duplicate A', containerName: 'duplicate-a', ports: [{ id: 'dup-a', hostPort: 6060, containerPort: 60, protocol: 'tcp', description: '' }] }),
    service({ id: 'service-duplicate-b', name: 'Duplicate B', containerName: 'duplicate-b', ports: [{ id: 'dup-b', hostPort: 6060, containerPort: 60, protocol: 'tcp', description: '' }] }),
    service({
      id: 'service-retired',
      name: 'Retired app',
      containerName: 'retired-app',
      status: 'retired',
      ports: [{ id: 'port-retired', hostPort: 5050, containerPort: 50, protocol: 'tcp', description: '' }],
    }),
  ]
  const hosts = [host(), host({ id: 'host-two', name: 'origin-two', ipAddress: '192.0.2.11' })]
  const otherHostService = service({
    id: 'service-other-host',
    name: 'Other host app',
    containerName: 'other-host-app',
    hostId: 'host-two',
  })

  it('matches exactly, fills blanks, preserves manual values, and never says public', () => {
    const plan = planCloudflareSnapshot(parseCloudflareSnapshot(snapshot([
      { hostname: 'app.example.test', originHost: '192.0.2.10', originPort: 8080, accessConfigured: true },
      { hostname: 'manual.example.test', originHost: '192.0.2.10', originPort: 9090 },
      { hostname: 'proxy.example.test', originHost: '192.0.2.10', originPort: 7070 },
      { hostname: 'duplicate.example.test', originHost: '192.0.2.10', originPort: 6060 },
      { hostname: 'missing.example.test', originHost: '192.0.2.10', originPort: 9999 },
      { hostname: 'other.example.test', originHost: '192.0.2.11', originPort: 8080 },
      { hostname: 'retired.example.test', originHost: '192.0.2.10', originPort: 5050 },
    ])), inventory([...services, otherHostService], hosts), now)

    const byId = new Map(plan.records.map((record) => [record.serviceId, record]))
    expect(byId.get('service-one')).toMatchObject({
      decision: 'update',
      changes: ['applicationUrl', 'exposure'],
      after: { applicationUrl: 'https://app.example.test', exposure: 'reverse-proxy' },
      access: { configured: 'configured', enforcement: 'unknown' },
    })
    expect(byId.get('service-manual')).toMatchObject({
      decision: 'manual-preserved',
      changes: [],
      after: { applicationUrl: 'https://manual.example.test', exposure: 'public' },
    })
    expect(byId.get('service-proxy')).toMatchObject({
      decision: 'update',
      changes: ['applicationUrl'],
      after: { applicationUrl: 'https://proxy.example.test', exposure: 'reverse-proxy' },
      access: { configured: 'unknown', enforcement: 'unknown' },
    })
    expect(byId.get('service-other-host')).toMatchObject({ decision: 'update' })
    expect(plan.ambiguous.map((item) => item.hostname)).toEqual(['duplicate.example.test'])
    expect(plan.unmatched.map((item) => item.hostname)).toEqual(['missing.example.test'])
    expect(plan.skipped.map((item) => item.hostname)).toEqual(['retired.example.test'])
    expect(plan.summary).toMatchObject({
      routes: 7,
      matchedRoutes: 4,
      updates: 3,
      manualPreserved: 1,
      ambiguous: 1,
      unmatched: 1,
      skipped: 1,
    })
    expect(plan.records.some((record) => record.changes.includes('exposure') && record.after.exposure === 'public')).toBe(false)
    expect(plan.snapshot.freshness).toMatchObject({ state: 'fresh' })
    expect(plan.snapshot.provenance).toContain('no live Cloudflare API call')
  })

  it('groups several tunnel hostnames for one service into one update without choosing a URL', () => {
    const plan = planCloudflareSnapshot(parseCloudflareSnapshot(snapshot([
      { hostname: 'one.example.test', originHost: '192.0.2.10', originPort: 8080 },
      { hostname: 'two.example.test', originHost: '192.0.2.10', originPort: 8080 },
    ])), inventory([service()]), now)
    expect(plan.records).toHaveLength(2)
    expect(plan.records.every((record) => record.after.applicationUrl === '')).toBe(true)
    expect(plan.updates).toHaveLength(1)
    expect(plan.updates[0]).toMatchObject({
      serviceId: 'service-one',
      changes: ['exposure'],
      routes: ['one.example.test', 'two.example.test'],
    })
    expect(plan.records[0].changes).toEqual(['exposure'])
    expect(plan.records[1].changes).toEqual([])
    expect(plan.summary).toMatchObject({ updates: 1, urlConflicts: 2 })
  })

  it('treats conflicting duplicate Access evidence conservatively and order-independently', () => {
    const route = (accessConfigured?: boolean) => ({ hostname: 'app.example.test', originHost: '192.0.2.10', originPort: 8080, accessConfigured })
    const access = (routes: unknown[]) => planCloudflareSnapshot(parseCloudflareSnapshot(snapshot(routes)), inventory([service()]), now).records[0].access.configured
    expect(access([route(true), route(false)])).toBe('unknown')
    expect(access([route(false), route(true)])).toBe('unknown')
    expect(access([route(true), route(undefined)])).toBe('unknown')
    expect(access([route(undefined), route(true)])).toBe('unknown')
    expect(access([route(true), route(true)])).toBe('configured')
    expect(access([route(false), route(false)])).toBe('not-configured')
  })

  it('marks a hostname with several origins ambiguous instead of assigning a URL', () => {
    const plan = planCloudflareSnapshot(parseCloudflareSnapshot(snapshot([
      { hostname: 'shared.example.test', originHost: '192.0.2.10', originPort: 8080 },
      { hostname: 'shared.example.test', originHost: '192.0.2.10', originPort: 9090 },
    ])), inventory([
      service(),
      service({ id: 'service-two', name: 'Second app', containerName: 'second-app', ports: [{ id: 'port-two', hostPort: 9090, containerPort: 90, protocol: 'tcp', description: '' }] }),
    ]), now)
    expect(plan.records).toEqual([])
    expect(plan.ambiguous).toHaveLength(2)
    expect(plan.ambiguous.every((item) => item.reason.includes('more than one origin'))).toBe(true)
    expect(plan.updates).toEqual([])
  })

  it('requires an explicit timezone in capturedAt', () => {
    for (const value of ['2026-12-17T00:00:00', '2026-12-17', '2026-12-17 00:00:00Z']) {
      expect(() => parseCloudflareSnapshot({ ...snapshot([]), capturedAt: value })).toThrow(CloudflareSnapshotValidationError)
    }
    expect(parseCloudflareSnapshot({ ...snapshot([]), capturedAt: '2026-12-17T00:00:00+01:00' }).capturedAt).toBe('2026-12-16T23:00:00.000Z')
  })

  it('deduplicates identical routes and reports a stale plan as stale', () => {
    const parsed = parseCloudflareSnapshot(snapshot([
      { hostname: 'app.example.test', originHost: '192.0.2.10', originPort: 8080 },
      { hostname: 'app.example.test', originHost: '192.0.2.10', originPort: 8080 },
    ]))
    const plan = planCloudflareSnapshot(parsed, inventory([service()]), now + 48 * 60 * 60 * 1000)
    expect(plan.snapshot.routeCount).toBe(1)
    expect(plan.snapshot.freshness.state).toBe('stale')
  })
})

describe('Cloudflare preview store', () => {
  it('rechecks freshness at apply, not only at preview', () => {
    let current = now
    const store = new CloudflarePreviewStore({ now: () => current, maxAgeMs: 60 * 60 * 1000, ttlMs: 24 * 60 * 60 * 1000 })
    const preview = store.preview(snapshot([
      { hostname: 'app.example.test', originHost: '192.0.2.10', originPort: 8080 },
    ]), inventory([service()]))
    expect(preview.snapshot.freshness.state).toBe('fresh')
    current = now + 2 * 60 * 60 * 1000
    const repository = { applyServiceClassificationUpdates: () => 0 } as never
    expect(() => store.apply(preview.previewToken, preview.expectedInventoryRevision, repository)).toThrow(CloudflareSnapshotStaleError)
  })
})
