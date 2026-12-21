// @vitest-environment node
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DockerContainer, PreviewClient } from './portainer.js'
import { PortainerSyncService } from './portainer-sync.js'
import { DockerSyncService, dockerSyncOrigin } from './docker-sync.js'
import { buildApp } from './app.js'
import { openDatabase, type StackMapDatabase } from './database.js'
import { SqliteInventoryRepository } from './repository.js'

const databases: StackMapDatabase[] = []
afterEach(() => { for (const database of databases.splice(0)) database.checkpointAndClose() })

const targetA = { id: 'alpha', name: 'Docker alpha', url: 'https://docker-a.example' }
const targetB = { id: 'beta', name: 'Docker beta', url: 'https://docker-b.example' }

function fixture() {
  const database = openDatabase(':memory:')
  databases.push(database)
  const repository = new SqliteInventoryRepository(database.connection)
  return { database, repository }
}

function container(overrides: Partial<DockerContainer> = {}): DockerContainer {
  return { id: 'container-1', names: ['/web'], image: 'nginx:1', state: 'running', ports: [], mounts: [], networks: ['bridge'], ...overrides }
}

function client(containers: () => Promise<DockerContainer[]>, publicUrl = targetA.url, name = targetA.name): PreviewClient {
  return {
    environments: vi.fn(async () => [{ id: 1, name, containerEngine: 'docker', publicUrl }]),
    info: vi.fn(async () => ({ name, operatingSystem: 'Linux', osType: 'linux', architecture: 'amd64' })),
    version: vi.fn(async () => ({ version: '28.0.0', apiVersion: '1.48' })),
    containers: vi.fn(containers),
  }
}

function docker(repository: SqliteInventoryRepository, previewClient: PreviewClient, target = targetA, now: () => number = () => 1_000) {
  return new DockerSyncService(target, previewClient, repository, { now, intervalMs: 300_000, baseBackoffMs: 1_000, maxBackoffMs: 8_000 })
}

function portainer(repository: SqliteInventoryRepository, previewClient: PreviewClient, now: () => number = () => 1_000, origin = 'https://portainer.example') {
  return new PortainerSyncService(previewClient, 'read-only-token', repository, origin, { now, intervalMs: 300_000 })
}

function manualService(overrides: Record<string, unknown> = {}) {
  const timestamp = '2026-12-18T12:00:00.000Z'
  return {
    id: 'manual-service', name: 'Manual', containerName: 'manual', dockerImage: '', description: '',
    applicationUrl: '', status: 'active' as const, internalUrl: '', ports: [], paths: [], network: '',
    exposure: 'unknown' as const, dependencyIds: [], notes: '', createdAt: timestamp, updatedAt: timestamp,
    ...overrides,
  }
}

function seedHost(repository: SqliteInventoryRepository, name = targetA.name) {
  const timestamp = '2026-12-18T12:00:00.000Z'
  return repository.createHost({
    id: 'host-1', name, type: 'container-host', ipAddress: '', operatingSystem: '', notes: '',
    createdAt: timestamp, updatedAt: timestamp,
  })
}

describe('DockerSyncService', () => {
  it('is opt-in per target and reconciles under its own origin', async () => {
    const { repository } = fixture()
    const synced = docker(repository, client(async () => [container({
      ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }],
      mounts: [{ type: 'bind', source: '/srv/web', destination: '/config', readWrite: true }],
    })]))

    const first = await synced.syncNow()
    expect(first.summary).toMatchObject({ createdHosts: 1, createdServices: 1 })
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.portainerSyncRecords(dockerSyncOrigin('alpha'))).toHaveLength(1)

    const second = await synced.syncNow()
    expect(second.summary).toMatchObject({ createdServices: 0, unchangedServices: 1 })
    expect(repository.inventoryRevision()).toBe(1)
    synced.stop()
  })

  it('keeps disjoint Docker targets from erasing each other observations', async () => {
    const { repository } = fixture()
    let clock = 1_000
    const now = () => clock
    const alpha = docker(repository, client(async () => [container({ id: 'alpha-container', names: ['/alpha'] })], targetA.url, targetA.name), targetA, now)
    const beta = docker(repository, client(async () => [container({ id: 'beta-container', names: ['/beta'] })], targetB.url, targetB.name), targetB, now)

    clock = 1_000
    await alpha.syncNow()
    const alphaId = repository.listServices().find((item) => item.containerName === 'alpha')!.id
    expect(repository.listServices().find((item) => item.id === alphaId)!.observation).toMatchObject({ containerPresent: true })

    clock = 2_000
    await beta.syncNow()
    // beta's final absence pass must not write over alpha's positive evidence.
    expect(repository.listServices().find((item) => item.id === alphaId)!.observation).toMatchObject({ containerPresent: true })
    expect(repository.listServices().find((item) => item.containerName === 'beta')!.observation).toMatchObject({ containerPresent: true })

    clock = 3_000
    await alpha.syncNow()
    expect(repository.listServices().find((item) => item.id === alphaId)!.observation).toMatchObject({ containerPresent: true })
    expect(repository.listServices()).toHaveLength(2)
    alpha.stop()
    beta.stop()
  })

  it('alternates overlapping Docker and Portainer sources without fighting over fields', async () => {
    const { repository } = fixture()
    let clock = 1_000
    const now = () => clock
    let image = 'nginx:1'
    const shared = () => [container({ id: 'shared-container', names: ['/shared'], image })]
    const fromPortainer = portainer(repository, client(shared), now)
    const fromDocker = docker(repository, client(shared), targetA, now)

    await fromPortainer.syncNow()
    const serviceId = repository.listServices()[0].id
    expect(repository.listServices()).toHaveLength(1)

    clock = 2_000
    image = 'nginx:2'
    await fromDocker.syncNow()
    expect(repository.listServices()[0]).toMatchObject({ id: serviceId, dockerImage: 'nginx:2' })
    expect(repository.listServices()[0].observation).toMatchObject({ containerPresent: true })

    clock = 3_000
    image = 'nginx:3'
    await fromPortainer.syncNow()
    expect(repository.listServices()[0]).toMatchObject({ id: serviceId, dockerImage: 'nginx:3' })

    // A manual edit is preserved by whichever source observes next.
    const current = repository.listServices()[0]
    const { revision, ...record } = current
    repository.updateService({ ...record, dockerImage: 'manual:1' }, revision)
    clock = 4_000
    image = 'nginx:4'
    await fromDocker.syncNow()
    expect(repository.listServices()[0]).toMatchObject({ id: serviceId, dockerImage: 'manual:1' })

    fromPortainer.stop()
    fromDocker.stop()
  })

  it('does not erase evidence when a source disappears but another still holds the service', async () => {
    const { repository } = fixture()
    let clock = 1_000
    const now = () => clock
    let alphaContainers = [container({ id: 'shared-container', names: ['/shared'] })]
    const alpha = docker(repository, client(async () => alphaContainers, targetA.url, targetA.name), targetA, now)
    // A second source for the same verified host (Portainer-style origin).
    const watcher = portainer(repository, client(async () => [container({ id: 'shared-container', names: ['/shared'] })], targetA.url, targetA.name), now)

    await alpha.syncNow()
    const serviceId = repository.listServices()[0].id
    clock = 2_000
    await watcher.syncNow()
    expect(repository.listServices()).toHaveLength(1)

    alphaContainers = []
    clock = 3_000
    await alpha.syncNow()
    // The other source observed more recently, so alpha must not downgrade it.
    expect(repository.listServices().find((item) => item.id === serviceId)!.observation).toMatchObject({ containerPresent: true })
    alpha.stop()
    watcher.stop()
  })

  it('keeps inventory and observations unchanged on failure and resumes backoff after restart', async () => {
    const { repository } = fixture()
    let fail = false
    const previewClient = client(async () => {
      if (fail) throw new Error('discovery failed')
      return [container()]
    })
    const synced = docker(repository, previewClient)
    await synced.syncNow()
    const beforeServices = repository.listServices()
    const beforeObservation = beforeServices[0].observation

    fail = true
    await expect(synced.syncNow()).rejects.toMatchObject({ code: 'DOCKER_SYNC_FAILED' })
    expect(repository.listServices()).toEqual(beforeServices)
    expect(repository.listServices()[0].observation).toEqual(beforeObservation)
    expect(repository.portainerSyncState(dockerSyncOrigin('alpha'))).toMatchObject({ consecutiveFailures: 1 })

    // A fresh instance (restart) must read the persisted failure state, not reset it.
    const restarted = docker(repository, previewClient)
    const status = restarted.status()
    expect(status.consecutiveFailures).toBe(1)
    expect(status.backoffMs).toBe(1_000)
    expect(status.nextAttemptAt).toBeTruthy()

    fail = false
    const recovered = await restarted.syncNow()
    expect(recovered.consecutiveFailures).toBe(0)
    synced.stop()
    restarted.stop()
  })

  it('fails closed when sources disagree about a container identity', async () => {
    const { database, repository } = fixture()
    const first = docker(repository, client(async () => [container({ id: 'conflict-container', names: ['/one'] })]), targetA)
    await first.syncNow()
    const second = docker(repository, client(async () => [container({ id: 'other-container', names: ['/two'] })], targetB.url, targetB.name), targetB)
    await second.syncNow()
    expect(repository.listServices()).toHaveLength(2)

    const [one, two] = repository.listServices()
    const pointAtSameContainer = database.connection.prepare(`
      UPDATE portainer_sync_services SET container_id = 'conflict-container', service_id = ?
      WHERE origin = ? AND identity = ?
    `)
    pointAtSameContainer.run(one.id, dockerSyncOrigin('alpha'), 'one')
    pointAtSameContainer.run(two.id, dockerSyncOrigin('beta'), 'two')

    const third = docker(repository, client(async () => [container({ id: 'conflict-container', names: ['/three'] })]), { id: 'gamma', name: 'Docker gamma', url: 'https://docker-c.example' })
    const status = await third.syncNow()
    expect(status.summary.conflicts).toBeGreaterThanOrEqual(1)
    expect(repository.listServices()).toHaveLength(2)
    first.stop(); second.stop(); third.stop()
  })

  it('allows the same container name on distinct verified hosts and fails closed on same-host duplicates', async () => {
    const { repository } = fixture()
    const alpha = docker(repository, client(async () => [container({ id: 'alpha-web', names: ['/web'] })], targetA.url, targetA.name), targetA)
    await alpha.syncNow()
    const beta = docker(repository, client(async () => [container({ id: 'beta-web', names: ['/web'] })], targetB.url, targetB.name), targetB)
    const status = await beta.syncNow()
    expect(repository.listHosts()).toHaveLength(2)
    expect(repository.listServices()).toHaveLength(2)
    expect(status.summary.conflicts).toBe(0)

    // A contradictory duplicate on the same verified host fails closed.
    const host = repository.listHosts().find((item) => item.name === targetA.name)!
    const timestamp = '2026-12-18T12:00:00.000Z'
    repository.createService({
      id: 'duplicate-service', name: 'Duplicate', containerName: 'dup', dockerImage: '', description: '',
      applicationUrl: '', status: 'active', hostId: host.id, internalUrl: '', ports: [], paths: [], network: '',
      exposure: 'unknown', dependencyIds: [], notes: '', createdAt: timestamp, updatedAt: timestamp,
    })
    repository.createService({
      id: 'duplicate-service-2', name: 'Duplicate 2', containerName: 'dup', dockerImage: '', description: '',
      applicationUrl: '', status: 'active', hostId: host.id, internalUrl: '', ports: [], paths: [], network: '',
      exposure: 'unknown', dependencyIds: [], notes: '', createdAt: timestamp, updatedAt: timestamp,
    })
    const gamma = docker(repository, client(async () => [container({ id: 'gamma-dup', names: ['/dup'] })], targetA.url, targetA.name), { id: 'gamma', name: targetA.name, url: targetA.url })
    const gammaStatus = await gamma.syncNow()
    expect(gammaStatus.summary.conflicts).toBeGreaterThanOrEqual(1)
    alpha.stop(); beta.stop(); gamma.stop()
  })

  it('re-keys a renamed container and updates a recreated one without stale missing records', async () => {
    const { repository } = fixture()
    let clock = 1_000
    let current = [container({ id: 'container-1', names: ['/web'] })]
    const synced = docker(repository, client(async () => current), targetA, () => clock)
    await synced.syncNow()
    const serviceId = repository.listServices()[0].id

    clock = 2_000
    current = [container({ id: 'container-1', names: ['/renamed'] })]
    await synced.syncNow()
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.portainerSyncRecords(dockerSyncOrigin('alpha')).map((item) => item.identity)).toEqual(['renamed'])
    expect(repository.portainerSyncRecords(dockerSyncOrigin('alpha'))[0].missingSince).toBeUndefined()

    clock = 3_000
    current = [container({ id: 'container-recreated', names: ['/renamed'], image: 'nginx:2' })]
    await synced.syncNow()
    expect(repository.listServices()).toHaveLength(1)
    expect(repository.listServices()[0]).toMatchObject({ id: serviceId, dockerImage: 'nginx:2' })
    const records = repository.portainerSyncRecords(dockerSyncOrigin('alpha'))
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ identity: 'renamed', containerId: 'container-recreated' })
    expect(records[0].missingSince).toBeUndefined()
    synced.stop()
  })

  it('does not assert absence when the environment was not returned', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    const healthy = client(async () => [container({ id: 'env-container', names: ['/env'] })], targetA.url, targetA.name)
    const synced = docker(repository, healthy, targetA, now)
    await synced.syncNow()
    const serviceId = repository.listServices()[0].id

    const partial: PreviewClient = { ...healthy, environments: async () => [], containers: async () => [] }
    clock += 1_000
    const status = await docker(repository, partial, targetA, now).syncNow()
    expect(status.summary.unknownContainers).toBeGreaterThanOrEqual(1)
    expect(repository.listServices().find((item) => item.id === serviceId)!.observation).toMatchObject({ containerPresent: true })
    synced.stop()
  })

  it('asserts absence only when every other source reports missing', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    let alphaContainers = [container({ id: 'shared', names: ['/shared'] })]
    let watcherContainers = [container({ id: 'shared', names: ['/shared'] })]
    const alpha = docker(repository, client(async () => alphaContainers, targetA.url, targetA.name), targetA, now)
    const watcher = portainer(repository, client(async () => watcherContainers, targetA.url, targetA.name), now)

    await alpha.syncNow()
    const serviceId = repository.listServices()[0].id
    clock += 1_000
    await watcher.syncNow()

    // One source missing, one still present: no absence.
    alphaContainers = []
    clock += 1_000
    await alpha.syncNow()
    expect(repository.listServices().find((item) => item.id === serviceId)!.observation).toMatchObject({ containerPresent: true })

    // The other source also observes it gone, then both explicitly report missing.
    watcherContainers = []
    clock += 1_000
    await watcher.syncNow()
    clock += 1_000
    await alpha.syncNow()
    expect(repository.listServices().find((item) => item.id === serviceId)!.observation).toMatchObject({ containerPresent: false })
    alpha.stop()
    watcher.stop()
  })

  it('does not treat an old applied value as ownership after a manual edit', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    let image = 'nginx:1'
    const containers = () => [container({ id: 'owned', names: ['/owned'], image })]
    const fromDocker = docker(repository, client(async () => containers(), targetA.url, targetA.name), targetA, now)
    const fromPortainer = portainer(repository, client(async () => containers(), targetA.url, targetA.name), now)

    await fromDocker.syncNow()
    clock += 1_000
    image = 'nginx:2'
    await fromPortainer.syncNow()
    expect(repository.listServices()[0].dockerImage).toBe('nginx:2')

    // Manual edit back to a value an older source once observed.
    const current = repository.listServices()[0]
    const { revision, ...record } = current
    repository.updateService({ ...record, dockerImage: 'nginx:1' }, revision)

    clock += 1_000
    image = 'nginx:3'
    await fromDocker.syncNow()
    expect(repository.listServices()[0].dockerImage).toBe('nginx:1')
    fromDocker.stop()
    fromPortainer.stop()
  })

  it('ignores a stale non-owner snapshot when selecting applied provenance', async () => {
    const { database, repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    let image = 'nginx:1'
    const synced = docker(repository, client(async () => [container({ id: 'prior', names: ['/prior'], image })], targetA.url, targetA.name), targetA, now)
    await synced.syncNow()
    const serviceId = repository.listServices()[0].id

    // A newer record from another origin that never applied anything.
    database.connection.prepare(`
      INSERT INTO portainer_sync_services (origin, environment_id, identity, container_id, service_id, observed_json, last_seen_at)
      VALUES ('docker:stale', 1, 'prior', 'prior', ?, ?, '2026-12-18T12:00:02.000Z')
    `).run(serviceId, JSON.stringify({ dockerImage: '', network: '', status: 'active', ports: [], paths: [], dependencyIds: [] }))

    clock = Date.parse('2026-12-18T12:00:03Z')
    image = 'nginx:9'
    await synced.syncNow()
    expect(repository.listServices()[0].dockerImage).toBe('nginx:9')
    synced.stop()
  })

  it('retains Portainer dependencies, ports and evidence when Docker cannot observe them', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    const dbContainer: DockerContainer = {
      ...container({ id: 'db', names: ['/db'], ports: [{ privatePort: 5432, publicPort: 15432, type: 'tcp', ip: '0.0.0.0' }] }),
      compose: { project: 'app', service: 'db', dependsOn: [], dependsOnState: 'empty' },
    }
    const webContainer: DockerContainer = {
      ...container({ id: 'web', names: ['/web'], ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }] }),
      compose: { project: 'app', service: 'web', dependsOn: ['db'], dependsOnState: 'parsed' },
    }
    const rich = portainer(repository, client(async () => [dbContainer, webContainer], targetA.url, targetA.name), now)
    await rich.syncNow()
    const web = repository.listServices().find((item) => item.containerName === 'web')!
    expect(web.dependencyIds).toHaveLength(1)
    expect(web.ports).toHaveLength(1)

    // Direct Docker has no Compose metadata and no port data: a poorer source.
    clock += 1_000
    const poor = docker(repository, client(async () => [
      container({ id: 'db', names: ['/db'] }),
      container({ id: 'web', names: ['/web'] }),
    ], targetA.url, targetA.name), targetA, now)
    await poor.syncNow()
    const after = repository.listServices().find((item) => item.containerName === 'web')!
    expect(after.dependencyIds).toEqual(web.dependencyIds)
    expect(after.ports.map((item) => item.id)).toEqual(web.ports.map((item) => item.id))
    expect(after.observation).toMatchObject({ containerPresent: true })
    rich.stop()
    poor.stop()
  })

  it('never transfers ownership of a matching manual scalar', async () => {
    const { repository } = fixture()
    const host = seedHost(repository)
    repository.createService(manualService({ id: 'manual-1', containerName: 'manual-web', dockerImage: 'nginx:1', hostId: host.id }))
    let image = 'nginx:1'
    const synced = docker(repository, client(async () => [container({ id: 'manual-container', names: ['/manual-web'], image })], targetA.url, targetA.name), targetA)

    await synced.syncNow()
    image = 'nginx:2'
    await synced.syncNow()
    expect(repository.listServices()[0].dockerImage).toBe('nginx:1')
    synced.stop()
  })

  it('never transfers ownership of matching manual ports or paths', async () => {
    const { repository } = fixture()
    const host = seedHost(repository)
    repository.createService(manualService({
      id: 'manual-1', containerName: 'manual-web', hostId: host.id,
      ports: [{ id: 'manual-port', hostPort: 8080, containerPort: 80, protocol: 'tcp', description: '' }],
      paths: [{ id: 'manual-path', hostPath: '/srv/manual', containerPath: '/data', purpose: 'Data', readOnly: false }],
    }))
    let containers = [container({
      id: 'manual-container', names: ['/manual-web'],
      ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }],
      mounts: [{ type: 'bind', source: '/srv/manual', destination: '/data', readWrite: true }],
    })]
    const synced = docker(repository, client(async () => containers, targetA.url, targetA.name), targetA)
    await synced.syncNow()

    // Discovery changes to nothing observable: manual rows must survive.
    containers = [container({ id: 'manual-container', names: ['/manual-web'] })]
    await synced.syncNow()
    const after = repository.listServices()[0]
    expect(after.ports.map((item) => item.id)).toEqual(['manual-port'])
    expect(after.paths.map((item) => item.id)).toEqual(['manual-path'])
    synced.stop()
  })

  it('orders applied provenance by application time, not presence refresh', async () => {
    const { database, repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    let image = 'a'
    const synced = docker(repository, client(async () => [container({ id: 'prov', names: ['/prov'], image })], targetA.url, targetA.name), targetA, now)
    await synced.syncNow()
    const serviceId = repository.listServices()[0].id

    // A newer presence record from another origin whose applied values are older.
    database.connection.prepare(`
      INSERT INTO portainer_sync_services (origin, environment_id, identity, container_id, service_id, observed_json, last_seen_at)
      VALUES ('docker:other', 1, 'prov', 'prov', ?, ?, ?)
    `).run(serviceId, JSON.stringify({
      applied: true, appliedAt: new Date(clock - 1_000).toISOString(), appliedFields: { dockerImage: 'b' },
      dockerImage: 'b', network: 'bridge', status: 'active', ports: [], paths: [], dependencyIds: [],
    }), new Date(clock + 2_000).toISOString())
    // Make this source's next run a non-owner refresh by moving its presence ahead.
    database.connection.prepare("UPDATE portainer_sync_services SET last_seen_at = ? WHERE origin = 'docker:alpha'").run(new Date(clock + 5_000).toISOString())

    clock += 3_000
    const other = docker(repository, client(async () => [container({ id: 'prov', names: ['/prov'], image: 'c' })], targetA.url, targetA.name), { id: 'other', name: 'Docker other', url: targetA.url }, now)
    await other.syncNow()

    clock += 4_000
    image = 'd'
    await synced.syncNow()
    expect(repository.listServices()[0].dockerImage).toBe('d')
    synced.stop()
    other.stop()
  })

  it('keeps another source dependencies when this source explicitly reports none', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    const db = { ...container({ id: 'dep-db', names: ['/db'] }), compose: { project: 'app', service: 'db', dependsOn: [], dependsOnState: 'empty' as const } }
    const web = { ...container({ id: 'dep-web', names: ['/web'] }), compose: { project: 'app', service: 'web', dependsOn: ['db'], dependsOnState: 'parsed' as const } }
    const first = portainer(repository, client(async () => [db, web], targetA.url, targetA.name), now)
    await first.syncNow()
    const applied = repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds
    expect(applied).toHaveLength(1)

    clock += 1_000
    const webNone = { ...web, compose: { project: 'app', service: 'web', dependsOn: [], dependsOnState: 'empty' as const } }
    const second = portainer(repository, client(async () => [db, webNone], targetA.url, targetA.name), now, 'https://portainer-b.example')
    await second.syncNow()
    expect(repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds).toEqual(applied)
    first.stop()
    second.stop()
  })

  it('does not mutate a port row owned by another source', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    const rich = portainer(repository, client(async () => [container({
      id: 'row-container', names: ['/row'],
      ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }],
    })], targetA.url, targetA.name), now)
    await rich.syncNow()
    const owned = repository.listServices()[0].ports[0]
    expect(owned.hostPort).toBe(8080)

    clock += 1_000
    const poor = docker(repository, client(async () => [container({
      id: 'row-container', names: ['/row'],
      ports: [{ privatePort: 80, publicPort: 9090, type: 'tcp', ip: '0.0.0.0' }],
    })], targetA.url, targetA.name), targetA, now)
    await poor.syncNow()
    const after = repository.listServices()[0].ports
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({ id: owned.id, hostPort: 8080 })
    rich.stop()
    poor.stop()
  })

  it('does not claim or mutate a foreign row matched exactly', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    const shared = (ports: DockerContainer['ports'], mounts: DockerContainer['mounts']) =>
      client(async () => [container({ id: 'shared-row', names: ['/shared'], ports, mounts })], targetA.url, targetA.name)
    const a = portainer(repository, shared(
      [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }],
      [{ type: 'bind', source: '/srv/shared', destination: '/data', readWrite: false }],
    ), now, 'https://portainer-a.example')
    await a.syncNow()
    const owned = repository.listServices()[0]

    // B matches A's rows exactly, then reports changed values.
    clock += 1_000
    const b = portainer(repository, shared(
      [{ privatePort: 80, publicPort: 9090, type: 'tcp', ip: '0.0.0.0' }],
      [{ type: 'bind', source: '/srv/other', destination: '/data', readWrite: true }],
    ), now, 'https://portainer-b.example')
    await b.syncNow()
    const changed = repository.listServices()[0]
    expect(changed.ports).toHaveLength(1)
    expect(changed.ports[0]).toMatchObject({ id: owned.ports[0].id, hostPort: 8080 })
    expect(changed.paths[0]).toMatchObject({ id: owned.paths[0].id, hostPath: '/srv/shared', readOnly: owned.paths[0].readOnly })

    // B then observes nothing: A's rows survive.
    clock += 1_000
    const bAbsent = portainer(repository, shared([], []), now, 'https://portainer-b.example')
    await bAbsent.syncNow()
    const absent = repository.listServices()[0]
    expect(absent.ports.map((item) => item.id)).toEqual([owned.ports[0].id])
    expect(absent.paths.map((item) => item.id)).toEqual([owned.paths[0].id])
    a.stop(); b.stop(); bAbsent.stop()
  })

  it('preserves dependency ownership across unknown and none cycles', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    const db = { ...container({ id: 'dep-db', names: ['/db'] }), compose: { project: 'app', service: 'db', dependsOn: [], dependsOnState: 'empty' as const } }
    const web = (dependsOnState: 'parsed' | 'absent' | 'empty', dependsOn: string[]) => ({
      ...container({ id: 'dep-web', names: ['/web'] }),
      compose: { project: 'app', service: 'web', dependsOn, dependsOnState },
    })
    const a = portainer(repository, client(async () => [db, web('parsed', ['db'])], targetA.url, targetA.name), now, 'https://portainer-a.example')
    await a.syncNow()
    const edge = repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds
    expect(edge).toHaveLength(1)

    clock += 1_000
    const bUnknown = portainer(repository, client(async () => [db, web('absent', [])], targetA.url, targetA.name), now, 'https://portainer-b.example')
    await bUnknown.syncNow()
    expect(repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds).toEqual(edge)

    clock += 1_000
    const bNone = portainer(repository, client(async () => [db, web('empty', [])], targetA.url, targetA.name), now, 'https://portainer-b.example')
    await bNone.syncNow()
    expect(repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds).toEqual(edge)

    // The original owner can still clear its own edge later.
    clock += 1_000
    const aNone = portainer(repository, client(async () => [db, web('empty', [])], targetA.url, targetA.name), now, 'https://portainer-a.example')
    await aNone.syncNow()
    expect(repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds).toEqual([])
    for (const service of [a, bUnknown, bNone, aNone]) service.stop()
  })

  it('relinquishes row ownership after a manual annotation edit', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    let containers = [container({
      id: 'annotated', names: ['/annotated'],
      ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp', ip: '0.0.0.0' }],
      mounts: [{ type: 'bind', source: '/srv/annotated', destination: '/data', readWrite: true }],
    })]
    const synced = docker(repository, client(async () => containers, targetA.url, targetA.name), targetA, now)
    await synced.syncNow()

    const current = repository.listServices()[0]
    const { revision, ...record } = current
    repository.updateService({
      ...record,
      ports: record.ports.map((item) => ({ ...item, description: 'manual note' })),
      paths: record.paths.map((item) => ({ ...item, purpose: 'Manual purpose' })),
    }, revision)

    // Unchanged mapping must not launder the manual annotations into ownership.
    clock += 1_000
    await synced.syncNow()
    clock += 1_000
    containers = [container({ id: 'annotated', names: ['/annotated'] })]
    await synced.syncNow()

    const after = repository.listServices()[0]
    expect(after.ports.map((item) => item.id)).toEqual([current.ports[0].id])
    expect(after.paths.map((item) => item.id)).toEqual([current.paths[0].id])
    expect(after.ports[0].description).toBe('manual note')
    expect(after.paths[0].purpose).toBe('Manual purpose')
    synced.stop()
  })

  it('does not change readOnly on a foreign path row', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    const a = portainer(repository, client(async () => [container({
      id: 'ro-row', names: ['/ro'],
      mounts: [{ type: 'bind', source: '/srv/ro', destination: '/data', readWrite: false }],
    })], targetA.url, targetA.name), now, 'https://portainer-a.example')
    await a.syncNow()
    const owned = repository.listServices()[0].paths[0]

    clock += 1_000
    const b = portainer(repository, client(async () => [container({
      id: 'ro-row', names: ['/ro'],
      mounts: [{ type: 'bind', source: '/srv/ro', destination: '/data', readWrite: true }],
    })], targetA.url, targetA.name), now, 'https://portainer-b.example')
    await b.syncNow()
    expect(owned.readOnly).toBe(true)
    expect(repository.listServices()[0].paths[0]).toMatchObject({ id: owned.id, readOnly: true })
    a.stop(); b.stop()
  })

  it('never claims a preexisting manual dependency edge', async () => {
    const { repository } = fixture()
    const host = seedHost(repository)
    const db = repository.createService(manualService({ id: 'manual-db', name: 'db', containerName: 'db', hostId: host.id }))
    repository.createService(manualService({ id: 'manual-web', name: 'web', containerName: 'web', hostId: host.id, dependencyIds: [db.id] }))
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    const dbContainer = { ...container({ id: 'dep-db', names: ['/db'] }), compose: { project: 'app', service: 'db', dependsOn: [], dependsOnState: 'empty' as const } }
    const webContainer = { ...container({ id: 'dep-web', names: ['/web'] }), compose: { project: 'app', service: 'web', dependsOn: ['db'], dependsOnState: 'parsed' as const } }
    const synced = portainer(repository, client(async () => [dbContainer, webContainer], targetA.url, targetA.name), now, 'https://portainer-b.example')
    await synced.syncNow()
    expect(repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds).toEqual([db.id])

    clock += 1_000
    const none = { ...webContainer, compose: { project: 'app', service: 'web', dependsOn: [], dependsOnState: 'empty' as const } }
    const clearer = portainer(repository, client(async () => [dbContainer, none], targetA.url, targetA.name), now, 'https://portainer-b.example')
    await clearer.syncNow()
    expect(repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds).toEqual([db.id])
    synced.stop(); clearer.stop()
  })

  it('does not let a matching explicit source acquire another source edge', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    const db = { ...container({ id: 'dep-db', names: ['/db'] }), compose: { project: 'app', service: 'db', dependsOn: [], dependsOnState: 'empty' as const } }
    const web = { ...container({ id: 'dep-web', names: ['/web'] }), compose: { project: 'app', service: 'web', dependsOn: ['db'], dependsOnState: 'parsed' as const } }
    const a = portainer(repository, client(async () => [db, web], targetA.url, targetA.name), now, 'https://portainer-a.example')
    await a.syncNow()
    const edge = repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds
    expect(edge).toHaveLength(1)

    clock += 1_000
    const bExplicit = portainer(repository, client(async () => [db, web], targetA.url, targetA.name), now, 'https://portainer-b.example')
    await bExplicit.syncNow()
    clock += 1_000
    const bNone = portainer(repository, client(async () => [db, { ...web, compose: { project: 'app', service: 'web', dependsOn: [], dependsOnState: 'empty' as const } }], targetA.url, targetA.name), now, 'https://portainer-b.example')
    await bNone.syncNow()
    expect(repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds).toEqual(edge)

    // The original owner can still clear its own edge.
    clock += 1_000
    const aNone = portainer(repository, client(async () => [db, { ...web, compose: { project: 'app', service: 'web', dependsOn: [], dependsOnState: 'empty' as const } }], targetA.url, targetA.name), now, 'https://portainer-a.example')
    await aNone.syncNow()
    expect(repository.listServices().find((item) => item.containerName === 'web')!.dependencyIds).toEqual([])
    for (const service of [a, bExplicit, bNone, aNone]) service.stop()
  })

  it('records an owned readOnly update so the row can be removed later', async () => {
    const { repository } = fixture()
    let clock = Date.parse('2026-12-18T12:00:00Z')
    const now = () => clock
    let containers = [container({
      id: 'ro-owned', names: ['/ro-owned'],
      mounts: [{ type: 'bind', source: '/srv/owned', destination: '/data', readWrite: false }],
    })]
    const synced = docker(repository, client(async () => containers, targetA.url, targetA.name), targetA, now)
    await synced.syncNow()
    expect(repository.listServices()[0].paths[0].readOnly).toBe(true)

    clock += 1_000
    containers = [container({
      id: 'ro-owned', names: ['/ro-owned'],
      mounts: [{ type: 'bind', source: '/srv/owned', destination: '/data', readWrite: true }],
    })]
    await synced.syncNow()
    expect(repository.listServices()[0].paths[0].readOnly).toBe(false)

    clock += 1_000
    containers = [container({ id: 'ro-owned', names: ['/ro-owned'] })]
    await synced.syncNow()
    expect(repository.listServices()[0].paths).toEqual([])
    synced.stop()
  })

  it('skips sensitive mounts and named volumes', async () => {
    const { repository } = fixture()
    const synced = docker(repository, client(async () => [container({
      mounts: [
        { type: 'bind', source: '/srv/private/credentials', destination: '/run/secrets', readWrite: false },
        { type: 'volume', source: 'data', destination: '/data', readWrite: true },
      ],
    })]))
    const status = await synced.syncNow()
    expect(repository.listServices()[0].paths).toEqual([])
    expect(status.summary.secretMountsSkipped).toBe(1)
    expect(status.summary.namedVolumesSkipped).toBe(1)
    synced.stop()
  })
})

describe('Docker sync API', () => {
  it('reports per-target status and triggers a synthetic sync end to end', async () => {
    const database = openDatabase(':memory:')
    const fetcher = vi.fn(async (input: string) => {
      if (input.endsWith('/info')) return new Response(JSON.stringify({ Name: 'Docker lab', OperatingSystem: 'Linux', OSType: 'linux', Architecture: 'amd64' }), { headers: { 'content-type': 'application/json' } })
      if (input.endsWith('/version')) return new Response(JSON.stringify({ Version: '28.0.0', ApiVersion: '1.48' }), { headers: { 'content-type': 'application/json' } })
      return new Response(JSON.stringify([{ Id: 'container-1', Names: ['/web'], Image: 'nginx:1', State: 'running', Ports: [], Mounts: [], NetworkSettings: { Networks: { bridge: {} } } }]), { headers: { 'content-type': 'application/json' } })
    })
    const app = await buildApp({
      database,
      staticRoot: path.join(process.cwd(), '.no-static'),
      dockerTargets: [targetA],
      dockerSyncEnabled: true,
      dockerSyncIntervalMs: 60_000,
      dockerFetcher: fetcher,
    })
    try {
      const status = await app.inject({ method: 'GET', url: '/api/v1/docker/sync/status' })
      expect(status.statusCode).toBe(200)
      expect(status.json().data).toMatchObject({ enabled: true, targets: [{ id: 'alpha', name: 'Docker alpha' }] })

      const trigger = await app.inject({ method: 'POST', url: '/api/v1/docker/sync', payload: { targetId: 'alpha' } })
      expect(trigger.statusCode).toBe(200)
      expect(trigger.json().data.summary).toMatchObject({ createdServices: 1 })

      const services = await app.inject({ method: 'GET', url: '/api/v1/services' })
      expect(services.json().data).toHaveLength(1)

      const invalid = await app.inject({ method: 'POST', url: '/api/v1/docker/sync', payload: { targetId: 'unknown' } })
      expect(invalid.statusCode).toBe(400)
      expect(invalid.json().error.code).toBe('DOCKER_TARGET_INVALID')
    } finally {
      await app.close()
    }
  })
})
