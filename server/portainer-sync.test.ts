// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DockerContainer, PreviewClient } from './portainer.js'
import { PortainerSyncService } from './portainer-sync.js'
import { openDatabase, type StackMapDatabase } from './database.js'
import { SqliteInventoryRepository } from './repository.js'

const databases: StackMapDatabase[] = []
afterEach(() => { for (const database of databases.splice(0)) database.checkpointAndClose() })

const origin = 'https://portainer.example'

function fixture() {
  const database = openDatabase(':memory:')
  databases.push(database)
  const repository = new SqliteInventoryRepository(database.connection)
  return { database, repository }
}

function container(overrides: Partial<DockerContainer> = {}): DockerContainer {
  return { id: 'container-1', names: ['/web'], image: 'nginx:1', state: 'running', ports: [], mounts: [], networks: ['bridge'], ...overrides }
}

function manualService(overrides: Record<string, unknown> = {}) {
  const timestamp = '2026-12-15T12:00:00.000Z'
  return {
    id: 'manual-service', name: 'Manual', containerName: 'manual', dockerImage: '', description: '',
    applicationUrl: '', status: 'active' as const, internalUrl: '', ports: [], paths: [], network: '',
    exposure: 'unknown' as const, dependencyIds: [], notes: '', createdAt: timestamp, updatedAt: timestamp,
    ...overrides,
  }
}

function hostRecord(overrides: Record<string, unknown> = {}) {
  const timestamp = '2026-12-15T12:00:00.000Z'
  return {
    id: 'host-1', name: 'OMV', type: 'nas' as const, ipAddress: '', operatingSystem: 'Linux', notes: '',
    createdAt: timestamp, updatedAt: timestamp, ...overrides,
  }
}

function client(containers: () => Promise<DockerContainer[]>, environments: Array<{ id: number; name: string; containerEngine: string; publicUrl: string }> = [{ id: 1, name: 'OMV', containerEngine: 'docker', publicUrl: origin }]): PreviewClient {
  return {
    environments: vi.fn(async () => environments),
    info: vi.fn(async () => ({ name: 'OMV', operatingSystem: 'Linux', osType: 'linux', architecture: 'amd64' })),
    version: vi.fn(async () => ({ version: '28.0.0', apiVersion: '1.48' })),
    containers: vi.fn(containers),
  }
}

function service(repository: SqliteInventoryRepository, previewClient: PreviewClient, now: () => number = () => 1_000) {
  return new PortainerSyncService(previewClient, 'read-only-token', repository, origin, { now, intervalMs: 300_000, baseBackoffMs: 1_000, maxBackoffMs: 8_000 })
}

describe('PortainerSyncService', () => {
  it('creates one host and service, then is idempotent without advancing inventory', async () => {
    const { repository } = fixture()
    const synced = service(repository, client(async () => [container({
      ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }],
      mounts: [{ type: 'bind', source: '/srv/web', destination: '/config', readWrite: true }],
    })]))

    const first = await synced.syncNow()
    expect(first.summary).toMatchObject({ createdHosts: 1, createdServices: 1, updatedServices: 0 })
    expect(repository.listHosts()).toHaveLength(1)
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.listServices()[0]).toMatchObject({
      containerName: 'web', dockerImage: 'nginx:1', network: 'bridge', status: 'active',
      ports: [{ hostPort: 8080, containerPort: 80, protocol: 'tcp' }],
      paths: [{ hostPath: '/srv/web', containerPath: '/config', purpose: 'Configuration' }],
      observation: { source: 'sync', containerPresent: true, ports: 'observed', mounts: 'bind', network: 'observed' },
    })
    expect(repository.inventoryRevision()).toBe(1)

    const second = await synced.syncNow()
    expect(second.summary).toMatchObject({ createdHosts: 0, createdServices: 0, updatedServices: 0, unchangedServices: 1 })
    expect(repository.listHosts()).toHaveLength(1)
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.inventoryRevision()).toBe(1)
    synced.stop()
  })

  it('keeps identity stable across container recreation and updates owned fields', async () => {
    const { repository } = fixture()
    let current = [container()]
    const synced = service(repository, client(async () => current))

    await synced.syncNow()
    const original = repository.listServices()[0]
    current = [container({ id: 'container-recreated', image: 'nginx:2' })]
    const second = await synced.syncNow()

    const services = repository.listServices()
    expect(services).toHaveLength(1)
    expect(services[0].id).toBe(original.id)
    expect(services[0].dockerImage).toBe('nginx:2')
    expect(services[0].revision).toBe(2)
    expect(second.summary).toMatchObject({ createdServices: 0, updatedServices: 1 })
    expect(repository.portainerSyncRecords(origin)[0].containerId).toBe('container-recreated')
    synced.stop()
  })

  it('preserves fields a user changed after the observed value', async () => {
    const { repository } = fixture()
    let current = [container()]
    const synced = service(repository, client(async () => current))
    await synced.syncNow()
    const observed = repository.listServices()[0]
    const { revision, ...record } = observed
    repository.updateService({ ...record, dockerImage: 'manual:1', applicationUrl: 'http://manual' }, revision)

    current = [container({ id: 'container-2', image: 'nginx:2' })]
    const status = await synced.syncNow()
    const updated = repository.listServices()[0]
    expect(updated.dockerImage).toBe('manual:1')
    expect(updated.applicationUrl).toBe('http://manual')
    expect(status.summary.manualFieldsPreserved).toBeGreaterThanOrEqual(1)
    synced.stop()
  })

  it('records named volumes and no-mount containers without inventing paths', async () => {    const { repository } = fixture()
    const synced = service(repository, client(async () => [
      container({ id: 'named', names: ['/named'], mounts: [{ type: 'volume', source: 'cache', destination: '/cache', readWrite: true }] }),
      container({ id: 'bare', names: ['/bare'], mounts: [] }),
    ]))

    const status = await synced.syncNow()
    const named = repository.listServices().find((item) => item.containerName === 'named')!
    const bare = repository.listServices().find((item) => item.containerName === 'bare')!
    expect(named.paths).toEqual([])
    expect(bare.paths).toEqual([])
    expect(named.observation?.mounts).toBe('named-volume')
    expect(bare.observation?.mounts).toBe('none')
    expect(status.summary.namedVolumesSkipped).toBeGreaterThanOrEqual(1)
    synced.stop()
  })

  it('links only explicit Compose dependencies and keeps unknown distinct from none', async () => {
    const { repository } = fixture()
    const synced = service(repository, client(async () => [
      container({
        id: 'db',
        names: ['/stack-db-1'],
        compose: { project: 'stack', service: 'db', dependsOn: [], dependsOnState: 'absent' },
      }),
      container({
        id: 'web',
        names: ['/stack-web-1'],
        compose: { project: 'stack', service: 'web', dependsOn: ['db'], dependsOnState: 'parsed' },
      }),
      container({
        id: 'empty',
        names: ['/stack-empty-1'],
        compose: { project: 'stack', service: 'empty', dependsOn: [], dependsOnState: 'empty' },
      }),
      container({ id: 'orphan', names: ['/orphan'] }),
    ]))

    const status = await synced.syncNow()
    const services = repository.listServices()
    const web = services.find((item) => item.containerName === 'stack-web-1')!
    const db = services.find((item) => item.containerName === 'stack-db-1')!
    expect(web.dependencyIds).toEqual([db.id])
    expect(status.summary).toMatchObject({ dependencyLinks: 1, dependencyNone: 1, dependencyUnknown: 2 })
    const records = repository.portainerSyncRecords(origin)
    expect(JSON.parse(records.find((item) => item.identity === 'stack-web-1')!.observed)).toMatchObject({ dependencyState: 'explicit' })
    expect(JSON.parse(records.find((item) => item.identity === 'stack-db-1')!.observed)).toMatchObject({ dependencyState: 'unknown' })
    expect(JSON.parse(records.find((item) => item.identity === 'stack-empty-1')!.observed)).toMatchObject({ dependencyState: 'none' })
    expect(JSON.parse(records.find((item) => item.identity === 'orphan')!.observed)).toMatchObject({ dependencyState: 'unknown' })
    synced.stop()
  })

  it('does not persist malformed or unresolved dependencies as partial edges', async () => {
    const { repository } = fixture()
    const synced = service(repository, client(async () => [
      container({
        id: 'malformed',
        names: ['/malformed'],
        compose: { project: 'stack', service: 'malformed', dependsOn: [], dependsOnState: 'invalid' },
      }),
      container({
        id: 'unresolved',
        names: ['/unresolved'],
        compose: { project: 'stack', service: 'unresolved', dependsOn: ['ghost'], dependsOnState: 'parsed' },
      }),
    ]))

    const status = await synced.syncNow()
    expect(repository.listServices().every((item) => item.dependencyIds.length === 0)).toBe(true)
    expect(status.summary).toMatchObject({ dependencyLinks: 0, dependencyUnknown: 2 })
    synced.stop()
  })

  it('keeps manual edges and does not resurrect a removed observed edge while unknown', async () => {
    const { repository } = fixture()
    let current = [
      container({
        id: 'db',
        names: ['/db'],
        compose: { project: 'stack', service: 'db', dependsOn: [], dependsOnState: 'absent' },
      }),
      container({
        id: 'web',
        names: ['/web'],
        compose: { project: 'stack', service: 'web', dependsOn: ['db'], dependsOnState: 'parsed' },
      }),
    ]
    const synced = service(repository, client(async () => current))
    await synced.syncNow()
    const db = repository.listServices().find((item) => item.containerName === 'db')!
    const web = repository.listServices().find((item) => item.containerName === 'web')!
    expect(web.dependencyIds).toEqual([db.id])

    // The user removes the automatically discovered edge.
    const { revision, ...record } = web
    repository.updateService({ ...record, dependencyIds: [] }, revision)
    // The source becomes unknown (label absent): the removed edge must not return.
    current = [
      container({
        id: 'db',
        names: ['/db'],
        compose: { project: 'stack', service: 'db', dependsOn: [], dependsOnState: 'absent' },
      }),
      container({
        id: 'web',
        names: ['/web'],
        compose: { project: 'stack', service: 'web', dependsOn: [], dependsOnState: 'absent' },
      }),
    ]
    await synced.syncNow()
    expect(repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds).toEqual([])

    // A manual edge survives a verified "none" from the source.
    const other = repository.createService(manualService({
      id: 'manual-other',
      name: 'Manual other',
      containerName: 'manual-other',
    }))
    const owner = repository.listServices().find((item) => item.containerName === 'web')!
    const { revision: ownerRevision, ...ownerRecord } = owner
    repository.updateService({ ...ownerRecord, dependencyIds: [other.id] }, ownerRevision)
    current = [
      container({
        id: 'web',
        names: ['/web'],
        compose: { project: 'stack', service: 'web', dependsOn: [], dependsOnState: 'empty' },
      }),
    ]
    await synced.syncNow()
    expect(repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds).toEqual([other.id])
    synced.stop()
  })

  it('retains owned port rows and their fingerprint while a container is stopped', async () => {
    const { repository } = fixture()
    const published = { privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }
    let current = [container({ ports: [published] })]
    const synced = service(repository, client(async () => current))
    await synced.syncNow()
    const original = repository.listServices()[0]
    expect(original.ports).toHaveLength(1)

    current = [container({ state: 'exited', ports: [] })]
    await synced.syncNow()
    const stopped = repository.listServices()[0]
    expect(stopped.ports).toEqual(original.ports)
    expect(stopped.observation).toMatchObject({ containerPresent: true, ports: 'unknown' })
    expect(JSON.parse(repository.portainerSyncRecords(origin)[0].observed).ports).toHaveLength(1)

    current = [container({ ports: [published] })]
    await synced.syncNow()
    expect(repository.listServices()[0].ports).toHaveLength(1)
    synced.stop()
  })

  it('never writes exposure from container metadata and preserves a manual value', async () => {
    const { repository } = fixture()
    const current = [container({ ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '127.0.0.1' }] })]
    const synced = service(repository, client(async () => current))
    await synced.syncNow()
    expect(repository.listServices()[0].exposure).toBe('unknown')
    expect(JSON.parse(repository.portainerSyncRecords(origin)[0].observed)).not.toHaveProperty('exposure')

    const observed = repository.listServices()[0]
    const { revision, ...record } = observed
    repository.updateService({ ...record, exposure: 'local' }, revision)
    await synced.syncNow()
    expect(repository.listServices()[0].exposure).toBe('local')
    synced.stop()
  })

  it('resolves Compose dependencies only within the same environment', async () => {
    const { repository } = fixture()
    const environments = [
      { id: 1, name: 'OMV', containerEngine: 'docker', publicUrl: origin },
      { id: 2, name: 'OMV', containerEngine: 'docker', publicUrl: origin },
    ]
    let call = 0
    const synced = service(repository, client(async () => {
      call += 1
      const suffix = call === 1 ? 'one' : 'two'
      return [
        container({
          id: `db-${suffix}`,
          names: [`/db-${suffix}`],
          compose: { project: 'stack', service: 'db', dependsOn: [], dependsOnState: 'absent' },
        }),
        container({
          id: `web-${suffix}`,
          names: [`/web-${suffix}`],
          compose: { project: 'stack', service: 'web', dependsOn: ['db'], dependsOnState: 'parsed' },
        }),
      ]
    }, environments))

    await synced.syncNow()
    const services = repository.listServices()
    const databases = services.filter((item) => item.containerName.startsWith('db-'))
    const webs = services.filter((item) => item.containerName.startsWith('web-'))
    expect(databases).toHaveLength(2)
    expect(webs).toHaveLength(2)
    for (const web of webs) {
      expect(web.dependencyIds).toHaveLength(1)
      const target = databases.find((item) => item.id === web.dependencyIds[0])!
      expect(target.hostId).toBe(web.hostId)
    }
    expect(webs[0].dependencyIds[0]).not.toBe(webs[1].dependencyIds[0])
    synced.stop()
  })

  it('excludes secret mounts from projected paths', async () => {
    const { repository } = fixture()
    const synced = service(repository, client(async () => [container({
      mounts: [
        { type: 'bind', source: '/home/example/.secrets/portainer-token', destination: '/run/secrets/token', readWrite: false },
        { type: 'bind', source: '/srv/app/config', destination: '/config', readWrite: true },
      ],
    })]))

    const status = await synced.syncNow()
    const created = repository.listServices()[0]
    expect(created.paths).toEqual([expect.objectContaining({ hostPath: '/srv/app/config', containerPath: '/config' })])
    expect(status.summary.secretMountsSkipped).toBe(1)
    synced.stop()
  })

  it('leaves inventory untouched when any environment discovery fails', async () => {
    const { repository } = fixture()
    const previewClient = client(async () => [container()], [
      { id: 1, name: 'OMV', containerEngine: 'docker', publicUrl: origin },
      { id: 2, name: 'Other', containerEngine: 'docker', publicUrl: origin },
    ])
    previewClient.containers = vi.fn(async (environmentId: number) => {
      if (environmentId === 2) throw new Error('Portainer rejected the request')
      return [container()]
    })
    const synced = service(repository, previewClient)

    await expect(synced.syncNow()).rejects.toMatchObject({ code: 'PORTAINER_SYNC_FAILED' })
    expect(repository.listHosts()).toEqual([])
    expect(repository.listServices()).toEqual([])
    expect(repository.inventoryRevision()).toBe(0)
    expect(repository.portainerSyncState(origin)).toMatchObject({ consecutiveFailures: 1 })
    synced.stop()
  })

  it('backs off after repeated failures and resets on success', async () => {
    const { repository } = fixture()
    let now = 1_000
    let healthy = false
    const previewClient = client(async () => { if (!healthy) throw new Error('temporarily unavailable'); return [container()] })
    const synced = service(repository, previewClient, () => now)

    await expect(synced.syncNow()).rejects.toMatchObject({ code: 'PORTAINER_SYNC_FAILED' })
    const first = repository.portainerSyncState(origin)
    now += 1_000
    await expect(synced.syncNow()).rejects.toMatchObject({ code: 'PORTAINER_SYNC_FAILED' })
    const second = repository.portainerSyncState(origin)
    expect(second?.consecutiveFailures).toBe(2)
    expect(Date.parse(second!.nextAttemptAt!) - now).toBeGreaterThan(Date.parse(first!.nextAttemptAt!) - 1_000)

    healthy = true
    now += 10_000
    const status = await synced.syncNow()
    expect(status.consecutiveFailures).toBe(0)
    expect(status.lastError).toBe('')
    expect(status.nextAttemptAt).toBe(new Date(now + 300_000).toISOString())
    synced.stop()
  })

  it('never deletes or retires a service whose container disappears', async () => {
    const { repository } = fixture()
    let current = [container()]
    const synced = service(repository, client(async () => current))
    await synced.syncNow()
    const created = repository.listServices()[0]

    current = []
    const status = await synced.syncNow()
    expect(status.summary.missingContainers).toBe(1)
    const after = repository.listServices()
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({ id: created.id, name: created.name, status: created.status, ports: created.ports, paths: created.paths })
    expect(after[0].observation).toMatchObject({ containerPresent: false, ports: 'unknown', mounts: 'unknown', network: 'unknown' })
    expect(repository.portainerSyncRecords(origin)[0].missingSince).toBeTruthy()
    synced.stop()
  })

  it('updates a changed owned port in place instead of appending a duplicate', async () => {
    const { repository } = fixture()
    let current = [container({ ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }] })]
    const synced = service(repository, client(async () => current))
    await synced.syncNow()
    const original = repository.listServices()[0].ports[0]

    current = [container({ id: 'container-2', ports: [{ privatePort: 80, publicPort: 9090, type: 'tcp', ip: '0.0.0.0' }] })]
    await synced.syncNow()

    const ports = repository.listServices()[0].ports
    expect(ports).toHaveLength(1)
    expect(ports[0]).toMatchObject({ id: original.id, hostPort: 9090, containerPort: 80, protocol: 'tcp' })
    synced.stop()
  })

  it('never overwrites a manually changed port on repeated sync', async () => {
    const { repository } = fixture()
    const current = [container({ ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }] })]
    const synced = service(repository, client(async () => current))
    await synced.syncNow()
    const observed = repository.listServices()[0]
    const { revision, ...record } = observed
    repository.updateService({ ...record, ports: record.ports.map((port) => ({ ...port, hostPort: 9091 })) }, revision)

    const second = await synced.syncNow()
    await synced.syncNow()
    expect(repository.listServices()[0].ports).toHaveLength(1)
    expect(repository.listServices()[0].ports[0].hostPort).toBe(9091)
    expect(second.summary.manualFieldsPreserved).toBeGreaterThanOrEqual(1)
    expect(repository.listServices()[0].ports[0].hostPort).toBe(9091)
    synced.stop()
  })

  it('removes stale observed ports and paths but keeps untouched services', async () => {
    const { repository } = fixture()
    let current = [container({
      ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }],
      mounts: [{ type: 'bind', source: '/srv/config', destination: '/config', readWrite: true }],
    })]
    const synced = service(repository, client(async () => current))
    await synced.syncNow()
    expect(repository.listServices()[0]).toMatchObject({ ports: [expect.objectContaining({ hostPort: 8080 })], paths: [expect.objectContaining({ containerPath: '/config' })] })

    current = [container({ id: 'container-2' })]
    await synced.syncNow()
    const repaired = repository.listServices()[0]
    expect(repaired.ports).toEqual([])
    expect(repaired.paths).toEqual([])
    expect(repository.listServices()).toHaveLength(1)
    synced.stop()
  })

  it('updates owned readOnly state and preserves a manual purpose', async () => {
    const { repository } = fixture()
    let readWrite = true
    let mounts = () => [{ type: 'bind' as const, source: '/srv/config', destination: '/config', readWrite }]
    const synced = service(repository, client(async () => [container({ mounts: mounts() })]))
    await synced.syncNow()
    const first = repository.listServices()[0]
    expect(first.paths[0]).toMatchObject({ readOnly: false, purpose: 'Configuration' })

    readWrite = false
    await synced.syncNow()
    const readOnlyUpdated = repository.listServices()[0]
    expect(readOnlyUpdated.paths).toHaveLength(1)
    expect(readOnlyUpdated.paths[0]).toMatchObject({ id: first.paths[0].id, readOnly: true })

    const { revision, ...record } = readOnlyUpdated
    repository.updateService({ ...record, paths: record.paths.map((item) => ({ ...item, purpose: 'My custom purpose' })) }, revision)
    mounts = () => []
    await synced.syncNow()
    const preserved = repository.listServices()[0]
    expect(preserved.paths).toHaveLength(1)
    expect(preserved.paths[0].purpose).toBe('My custom purpose')
    synced.stop()
  })

  it('adopts an unambiguous existing host and service on the first sync', async () => {
    const { repository } = fixture()
    const host = repository.createHost(hostRecord())
    const existing = repository.createService(manualService({ containerName: 'web', hostId: host.id }))
    const synced = service(repository, client(async () => [container({ names: ['/web'] })]))

    const status = await synced.syncNow()

    expect(repository.listHosts()).toHaveLength(1)
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.listServices()[0].id).toBe(existing.id)
    expect(status.summary).toMatchObject({ createdHosts: 0, createdServices: 0 })
    synced.stop()
  })

  it('preserves an existing Docker socket path across repeated sync', async () => {
    const { repository } = fixture()
    const host = repository.createHost(hostRecord())
    const socket = { id: 'socket', hostPath: '/var/run/docker.sock', containerPath: '/var/run/docker.sock', purpose: '', readOnly: false }
    const existing = repository.createService(manualService({ containerName: 'web', hostId: host.id, paths: [socket] }))
    const synced = service(repository, client(async () => [container({
      mounts: [{ type: 'bind', source: '/var/run/docker.sock', destination: '/var/run/docker.sock', readWrite: true }],
    })]))

    await synced.syncNow()
    await synced.syncNow()

    const current = repository.listServices().find((item) => item.id === existing.id)!
    expect(current.paths).toEqual([socket])
    synced.stop()
  })

  it('persists explicit unknown observations for legacy records but not unrelated manual records', async () => {    const { repository } = fixture()
    const manual = repository.createService(manualService())
    const legacy = repository.createService(manualService({ id: 'legacy-service', containerName: 'legacy' }))
    const timestamp = '2026-12-15T12:00:00.000Z'
    repository.connection.prepare("INSERT INTO portainer_sources (origin, created_at, last_imported_at) VALUES (?, ?, ?)").run(origin, timestamp, timestamp)
    const sourceId = repository.connection.prepare('SELECT id FROM portainer_sources WHERE origin = ?').pluck().get(origin)
    repository.connection.prepare("INSERT INTO portainer_container_bindings (source_id, environment_id, container_id, service_id, imported_at) VALUES (?, 1, 'legacy-container', ?, ?)").run(sourceId, legacy.id, timestamp)

    const synced = service(repository, client(async () => []))
    await synced.syncNow()

    // A source only asserts absence for services that belong to it; a pure
    // manual record has no source membership and keeps its own state.
    expect(repository.getService(manual.id)?.observation).toBeUndefined()
    expect(repository.getService(legacy.id)?.observation).toMatchObject({ source: 'legacy', containerPresent: false, ports: 'unknown', mounts: 'unknown', network: 'unknown' })
    synced.stop()
  })

  it('does not expose the server-side token in status', async () => {
    const { repository } = fixture()
    const synced = service(repository, client(async () => []))
    expect(JSON.stringify(synced.status())).not.toContain('read-only-token')
    synced.stop()
  })

  it('rolls back the whole plan when one entry is stale', () => {
    const { repository } = fixture()
    const timestamp = '2026-12-15T12:00:00.000Z'
    const existing = repository.createService({
      id: 'existing', name: 'Existing', containerName: 'existing', dockerImage: 'app:1', description: '',
      applicationUrl: '', status: 'active', internalUrl: '', ports: [], paths: [], network: '', exposure: 'unknown',
      dependencyIds: [], notes: '', createdAt: timestamp, updatedAt: timestamp,
    })
    const before = repository.inventorySnapshot()
    expect(() => repository.applyPortainerSync({
      origin,
      expectedRevision: before.revision,
      attemptedAt: timestamp,
      nextAttemptAt: timestamp,
      hosts: [],
      services: [
        {
          environmentId: 1, identity: 'new', containerId: 'new-container',
          create: {
            id: 'new', name: 'New', containerName: 'new', dockerImage: 'app:2', description: '',
            applicationUrl: '', status: 'active', internalUrl: '', ports: [], paths: [], network: '',
            exposure: 'unknown', dependencyIds: [], notes: '', createdAt: timestamp, updatedAt: timestamp,
          },
          observed: '{}',
        },
        {
          environmentId: 1, identity: 'existing', containerId: 'existing-container',
          update: { service: { ...existing, notes: 'changed' }, expectedRevision: existing.revision + 5 },
          observed: '{}',
        },
      ],
      observations: [],
      missing: [],
      summary: {},
    })).toThrow()
    expect(repository.inventorySnapshot()).toEqual(before)
  })
})
