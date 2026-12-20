import type Database from 'better-sqlite3'
import {
  exposures,
  hostTypes,
  portProtocols,
  serviceStatuses,
  type InventoryHost,
  type InventoryPath,
  type InventoryPort,
  type InventoryService,
  type NewInventoryHost,
  type NewInventoryService,
  type ServiceObservation,
} from './inventory.js'

type HostRow = {
  id: string
  name: string
  type: InventoryHost['type']
  ip_address: string
  operating_system: string
  notes: string
  revision: number
  created_at: string
  updated_at: string
}

type ServiceRow = {
  id: string
  name: string
  container_name: string
  docker_image: string
  description: string
  application_url: string
  status: InventoryService['status']
  host_id: string | null
  internal_url: string
  network: string
  exposure: InventoryService['exposure']
  notes: string
  revision: number
  created_at: string
  updated_at: string
}

export class InventoryNotFoundError extends Error {}
export class InventoryConflictError extends Error {}
export class InventoryValidationError extends Error {}
export class RestoreConflictError extends Error {
  constructor(public readonly code: 'RESTORE_PREVIEW_STALE' | 'RESTORE_PREVIEW_INVALID') {
    super(code)
  }
}
export class PortainerImportConflictError extends Error {
  constructor(public readonly code: 'PORTAINER_PREVIEW_STALE' | 'PORTAINER_ALREADY_BOUND') { super(code) }
}
export class ComposeImportConflictError extends Error {
  constructor(public readonly code: 'COMPOSE_PREVIEW_STALE' | 'COMPOSE_ALREADY_EXISTS') { super(code) }
}
export class PortainerSyncConflictError extends Error {
  constructor(public readonly code: 'PORTAINER_SYNC_STALE' | 'PORTAINER_SYNC_CONFLICT') { super(code) }
}
export interface InventorySnapshot {
  revision: number
  hosts: InventoryHost[]
  services: InventoryService[]
}
export interface PortainerBindingSnapshot {
  environments: Array<{ environmentId: number; hostId?: string }>
  containers: Array<{ environmentId: number; containerId: string; serviceId?: string }>
}
export interface PortainerImportSelection {
  origin: string
  expectedRevision: number
  hosts: Array<{ environmentId: number; host: NewInventoryHost }>
  services: Array<{ environmentId: number; containerId: string; service: NewInventoryService }>
}
export interface PortainerImportResult {
  inventoryRevision: number
  hostIds: string[]
  serviceIds: string[]
}
export interface ComposeImportSelection {
  expectedRevision: number
  services: NewInventoryService[]
}
export interface ComposeImportResult {
  inventoryRevision: number
  serviceIds: string[]
}

export interface PortainerSyncRecord {
  environmentId: number
  identity: string
  containerId: string
  serviceId?: string
  observed: string
  lastSeenAt: string
  missingSince?: string
}

export interface PortainerSyncState {
  lastAttemptAt?: string
  lastSuccessAt?: string
  lastError: string
  consecutiveFailures: number
  nextAttemptAt?: string
  summary: Record<string, number>
}

export interface PortainerSyncHostSelection {
  environmentId: number
  hostId?: string
  host?: NewInventoryHost
}

export interface PortainerSyncServiceSelection {
  environmentId: number
  identity: string
  /** Previous record key when a container was renamed but kept its container ID. */
  replacesIdentity?: string
  containerId: string
  serviceId?: string
  create?: NewInventoryService
  update?: { service: Omit<InventoryService, 'revision'>; expectedRevision: number }
  observed: string
}

export interface PortainerSyncPlan {
  origin: string
  expectedRevision: number
  attemptedAt: string
  nextAttemptAt: string
  hosts: PortainerSyncHostSelection[]
  services: PortainerSyncServiceSelection[]
  observations: PortainerSyncObservation[]
  missing: Array<{ environmentId: number; identity: string }>
  summary: Record<string, number>
}

export type PortainerSyncObservation = Omit<NonNullable<InventoryService['observation']>, 'updatedAt'> & { serviceId: string }

export interface PortainerSyncApplyResult {
  inventoryRevision: number
  summary: Record<string, number>
}

export interface PortainerSyncFailure {
  attemptedAt: string
  error: string
  consecutiveFailures: number
  nextAttemptAt: string
}
export type PortainerImportStage = 'source' | 'host' | 'service' | 'children' | 'binding' | 'revision'

export interface ServiceClassificationUpdate {
  id: string
  expectedRevision: number
  expectedApplicationUrl: string
  expectedExposure: InventoryService['exposure']
  applicationUrl: string
  exposure: InventoryService['exposure']
}

export class SqliteInventoryRepository {
  constructor(
    private readonly connection: Database.Database,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly afterPortainerImportStage?: (stage: PortainerImportStage) => void,
  ) {}

  inventoryRevision(): number {
    return this.readInventoryRevision().revision
  }

  inventorySnapshot(afterRevisionRead?: () => void): InventorySnapshot {
    return this.connection.transaction(() => {
      const revision = this.readInventoryRevision().revision
      afterRevisionRead?.()
      return {
        revision,
        hosts: this.listHosts(),
        services: this.listServices(),
      }
    })()
  }

  portainerBindings(origin: string): PortainerBindingSnapshot {
    const source = this.connection.prepare('SELECT id FROM portainer_sources WHERE origin = ?').get(origin) as { id: number } | undefined
    if (!source) return { environments: [], containers: [] }
    const environments = this.connection.prepare(`
      SELECT environment_id, host_id FROM portainer_host_bindings WHERE source_id = ?
    `).all(source.id) as Array<{ environment_id: number; host_id: string | null }>
    const containers = this.connection.prepare(`
      SELECT environment_id, container_id, service_id FROM portainer_container_bindings WHERE source_id = ?
    `).all(source.id) as Array<{ environment_id: number; container_id: string; service_id: string | null }>
    return {
      environments: environments.map((item) => ({ environmentId: item.environment_id, ...(item.host_id ? { hostId: item.host_id } : {}) })),
      containers: containers.map((item) => ({ environmentId: item.environment_id, containerId: item.container_id, ...(item.service_id ? { serviceId: item.service_id } : {}) })),
    }
  }

  /**
   * Container-to-service identity across every configured source, grouped so a
   * caller can fail closed when sources disagree. Container IDs are
   * engine-global, so a container imported or synced by Portainer resolves to
   * the same service when the Docker source reconciles it (and vice versa).
   */
  containerServiceBindings(): Array<{ containerId: string; serviceIds: string[] }> {
    const rows = this.connection.prepare(`
      SELECT container_id, service_id FROM portainer_container_bindings WHERE service_id IS NOT NULL
      UNION
      SELECT container_id, service_id FROM portainer_sync_services WHERE service_id IS NOT NULL
    `).all() as Array<{ container_id: string; service_id: string }>
    const grouped = new Map<string, Set<string>>()
    for (const row of rows) {
      if (!grouped.has(row.container_id)) grouped.set(row.container_id, new Set())
      grouped.get(row.container_id)!.add(row.service_id)
    }
    return [...grouped.entries()].map(([containerId, serviceIds]) => ({ containerId, serviceIds: [...serviceIds].sort() }))
  }

  /** Every reconciliation record across origins, for deterministic cross-source ownership. */
  syncSourceRecords(): Array<PortainerSyncRecord & { origin: string }> {
    const rows = this.connection.prepare(`
      SELECT origin, environment_id, identity, container_id, service_id, observed_json, last_seen_at, missing_since
      FROM portainer_sync_services ORDER BY origin, environment_id, identity
    `).all() as Array<{
      origin: string; environment_id: number; identity: string; container_id: string; service_id: string | null
      observed_json: string; last_seen_at: string; missing_since: string | null
    }>
    return rows.map((row) => ({
      origin: row.origin,
      environmentId: row.environment_id,
      identity: row.identity,
      containerId: row.container_id,
      ...(row.service_id ? { serviceId: row.service_id } : {}),
      observed: row.observed_json,
      lastSeenAt: row.last_seen_at,
      ...(row.missing_since ? { missingSince: row.missing_since } : {}),
    }))
  }

  importPortainer(selection: PortainerImportSelection): PortainerImportResult {
    if (!selection.services.length) throw new InventoryValidationError('Select at least one container to import')
    for (const { host } of selection.hosts) validateHost(host)
    for (const { service } of selection.services) validateService(service)
    return this.connection.transaction(() => {
      const { revision, storedValue } = this.readInventoryRevision()
      if (revision !== selection.expectedRevision) throw new PortainerImportConflictError('PORTAINER_PREVIEW_STALE')
      if (revision === Number.MAX_SAFE_INTEGER) throw new Error('Inventory revision cannot be incremented safely')
      const importedAt = this.now()
      this.connection.prepare(`
        INSERT INTO portainer_sources (origin, created_at, last_imported_at) VALUES (?, ?, ?)
        ON CONFLICT(origin) DO UPDATE SET last_imported_at = excluded.last_imported_at
      `).run(selection.origin, importedAt, importedAt)
      this.afterPortainerImportStage?.('source')
      const sourceId = this.connection.prepare('SELECT id FROM portainer_sources WHERE origin = ?').pluck().get(selection.origin) as number
      const bound = this.connection.prepare(`
        SELECT service_id FROM portainer_container_bindings
        WHERE source_id = ? AND environment_id = ? AND container_id = ?
      `)
      for (const item of selection.services) {
        const binding = bound.get(sourceId, item.environmentId, item.containerId) as { service_id: string | null } | undefined
        if (binding?.service_id) {
          throw new PortainerImportConflictError('PORTAINER_ALREADY_BOUND')
        }
      }
      const insertHost = this.connection.prepare(`
        INSERT INTO hosts (id, name, type, ip_address, operating_system, notes, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      `)
      const bindHost = this.connection.prepare(`
        INSERT INTO portainer_host_bindings (source_id, environment_id, host_id, imported_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(source_id, environment_id) DO UPDATE SET host_id = excluded.host_id, imported_at = excluded.imported_at
      `)
      for (const { environmentId, host } of selection.hosts) {
        insertHost.run(host.id, host.name, host.type, host.ipAddress, host.operatingSystem, host.notes, host.createdAt, host.updatedAt)
        bindHost.run(sourceId, environmentId, host.id, importedAt)
        this.afterPortainerImportStage?.('host')
      }
      const newlyBoundEnvironments = new Set(selection.hosts.map(({ environmentId }) => environmentId))
      for (const environmentId of new Set(selection.services.map((item) => item.environmentId))) {
        if (newlyBoundEnvironments.has(environmentId)) continue
        const targetHosts = [...new Set(selection.services.filter((item) => item.environmentId === environmentId).map((item) => item.service.hostId))]
        if (targetHosts.length === 1 && targetHosts[0]) bindHost.run(sourceId, environmentId, targetHosts[0], importedAt)
      }
      const hostExists = this.connection.prepare('SELECT 1 FROM hosts WHERE id = ?')
      const bindContainer = this.connection.prepare(`
        INSERT INTO portainer_container_bindings (source_id, environment_id, container_id, service_id, imported_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(source_id, environment_id, container_id) DO UPDATE
        SET service_id = excluded.service_id, imported_at = excluded.imported_at
        WHERE portainer_container_bindings.service_id IS NULL
      `)
      for (const { environmentId, containerId, service } of selection.services) {
        if (!service.hostId || !hostExists.get(service.hostId)) throw new InventoryValidationError('Selected target host does not exist')
        this.insertService(service)
        this.afterPortainerImportStage?.('service')
        this.replaceServiceChildren(service)
        this.afterPortainerImportStage?.('children')
        const binding = bindContainer.run(sourceId, environmentId, containerId, service.id, importedAt)
        if (binding.changes !== 1) throw new PortainerImportConflictError('PORTAINER_ALREADY_BOUND')
        this.afterPortainerImportStage?.('binding')
      }
      const nextRevision = revision + 1
      const updated = this.connection.prepare(`
        UPDATE application_metadata SET value = ? WHERE key = 'inventory_revision' AND value = ?
      `).run(String(nextRevision), storedValue)
      if (updated.changes !== 1) throw new PortainerImportConflictError('PORTAINER_PREVIEW_STALE')
      this.afterPortainerImportStage?.('revision')
      return { inventoryRevision: nextRevision, hostIds: selection.hosts.map(({ host }) => host.id), serviceIds: selection.services.map(({ service }) => service.id) }
    })()
  }

  importCompose(selection: ComposeImportSelection): ComposeImportResult {
    if (!selection.services.length) throw new InventoryValidationError('Select at least one service to import')
    for (const service of selection.services) validateService(service)
    return this.connection.transaction(() => {
      const { revision, storedValue } = this.readInventoryRevision()
      if (revision !== selection.expectedRevision) throw new ComposeImportConflictError('COMPOSE_PREVIEW_STALE')
      if (revision === Number.MAX_SAFE_INTEGER) throw new Error('Inventory revision cannot be incremented safely')
      const existingNames = new Set(
        (this.connection.prepare('SELECT container_name, host_id FROM services').all() as Array<{ container_name: string; host_id: string | null }>)
          .map((row) => `${row.host_id ?? ''}\0${row.container_name.trim().toLowerCase()}`),
      )
      const selectedNames = new Set<string>()
      for (const service of selection.services) {
        const key = `${service.hostId ?? ''}\0${service.containerName.trim().toLowerCase()}`
        if (existingNames.has(key) || selectedNames.has(key)) throw new ComposeImportConflictError('COMPOSE_ALREADY_EXISTS')
        if (!service.hostId) {
          const globalMatch = [...existingNames].some((name) => name.endsWith(`\0${service.containerName.trim().toLowerCase()}`))
          if (globalMatch) throw new ComposeImportConflictError('COMPOSE_ALREADY_EXISTS')
        }
        selectedNames.add(key)
        this.insertService(service)
        this.replaceServiceChildren(service)
      }
      const nextRevision = revision + 1
      const updated = this.connection.prepare(`
        UPDATE application_metadata SET value = ? WHERE key = 'inventory_revision' AND value = ?
      `).run(String(nextRevision), storedValue)
      if (updated.changes !== 1) throw new ComposeImportConflictError('COMPOSE_PREVIEW_STALE')
      return { inventoryRevision: nextRevision, serviceIds: selection.services.map((service) => service.id) }
    })()
  }

  portainerSyncRecords(origin: string): PortainerSyncRecord[] {
    const rows = this.connection.prepare(`
      SELECT environment_id, identity, container_id, service_id, observed_json, last_seen_at, missing_since
      FROM portainer_sync_services WHERE origin = ? ORDER BY environment_id, identity
    `).all(origin) as Array<{
      environment_id: number; identity: string; container_id: string; service_id: string | null
      observed_json: string; last_seen_at: string; missing_since: string | null
    }>
    return rows.map((row) => ({
      environmentId: row.environment_id,
      identity: row.identity,
      containerId: row.container_id,
      ...(row.service_id ? { serviceId: row.service_id } : {}),
      observed: row.observed_json,
      lastSeenAt: row.last_seen_at,
      ...(row.missing_since ? { missingSince: row.missing_since } : {}),
    }))
  }

  portainerSyncState(origin: string): PortainerSyncState | undefined {
    const row = this.connection.prepare(`
      SELECT last_attempt_at, last_success_at, last_error, consecutive_failures, next_attempt_at, summary_json
      FROM portainer_sync_state WHERE origin = ?
    `).get(origin) as {
      last_attempt_at: string | null; last_success_at: string | null; last_error: string
      consecutive_failures: number; next_attempt_at: string | null; summary_json: string
    } | undefined
    if (!row) return undefined
    return {
      ...(row.last_attempt_at ? { lastAttemptAt: row.last_attempt_at } : {}),
      ...(row.last_success_at ? { lastSuccessAt: row.last_success_at } : {}),
      lastError: row.last_error,
      consecutiveFailures: row.consecutive_failures,
      ...(row.next_attempt_at ? { nextAttemptAt: row.next_attempt_at } : {}),
      summary: parseSummary(row.summary_json),
    }
  }

  recordPortainerSyncFailure(origin: string, failure: PortainerSyncFailure): void {
    this.connection.prepare(`
      INSERT INTO portainer_sync_state (origin, last_attempt_at, last_error, consecutive_failures, next_attempt_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(origin) DO UPDATE SET
        last_attempt_at = excluded.last_attempt_at,
        last_error = excluded.last_error,
        consecutive_failures = excluded.consecutive_failures,
        next_attempt_at = excluded.next_attempt_at
    `).run(origin, failure.attemptedAt, failure.error, failure.consecutiveFailures, failure.nextAttemptAt)
  }

  applyPortainerSync(plan: PortainerSyncPlan): PortainerSyncApplyResult {
    for (const host of plan.hosts) {
      if (host.host) validateHost(host.host)
      else if (!host.hostId) throw new InventoryValidationError('A sync host selection requires an existing or new host')
    }
    for (const item of plan.services) {
      if (item.create) validateService(item.create)
      if (item.update) {
        validateService(item.update.service)
        validateRevision(item.update.expectedRevision)
      }
    }
    return this.connection.transaction(() => {
      const { revision, storedValue } = this.readInventoryRevision()
      if (revision !== plan.expectedRevision) throw new PortainerSyncConflictError('PORTAINER_SYNC_STALE')
      const sourceAt = plan.attemptedAt
      this.connection.prepare(`
        INSERT INTO portainer_sources (origin, created_at, last_imported_at) VALUES (?, ?, ?)
        ON CONFLICT(origin) DO UPDATE SET last_imported_at = excluded.last_imported_at
      `).run(plan.origin, sourceAt, sourceAt)
      const sourceId = this.connection.prepare('SELECT id FROM portainer_sources WHERE origin = ?').pluck().get(plan.origin) as number

      let inventoryChanged = false
      const hostExists = this.connection.prepare('SELECT 1 FROM hosts WHERE id = ?')
      const insertHost = this.connection.prepare(`
        INSERT INTO hosts (id, name, type, ip_address, operating_system, notes, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      `)
      const bindHost = this.connection.prepare(`
        INSERT INTO portainer_host_bindings (source_id, environment_id, host_id, imported_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(source_id, environment_id) DO UPDATE SET host_id = excluded.host_id, imported_at = excluded.imported_at
      `)
      for (const item of plan.hosts) {
        let hostId = item.hostId
        if (item.host) {
          insertHost.run(item.host.id, item.host.name, item.host.type, item.host.ipAddress, item.host.operatingSystem, item.host.notes, item.host.createdAt, item.host.updatedAt)
          hostId = item.host.id
          inventoryChanged = true
        }
        if (!hostId || !hostExists.get(hostId)) throw new InventoryValidationError('Selected sync host does not exist')
        bindHost.run(sourceId, item.environmentId, hostId, sourceAt)
      }

      const bindContainer = this.connection.prepare(`
        INSERT INTO portainer_container_bindings (source_id, environment_id, container_id, service_id, imported_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(source_id, environment_id, container_id) DO UPDATE
        SET service_id = excluded.service_id, imported_at = excluded.imported_at
      `)
      const recordContainer = this.connection.prepare(`
        INSERT INTO portainer_sync_services
          (origin, environment_id, identity, container_id, service_id, observed_json, last_seen_at, missing_since)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(origin, environment_id, identity) DO UPDATE SET
          container_id = excluded.container_id,
          service_id = excluded.service_id,
          observed_json = excluded.observed_json,
          last_seen_at = excluded.last_seen_at,
          missing_since = NULL
      `)
      for (const item of plan.services) {
        if (item.create) {
          this.insertService(item.create)
          this.replaceServiceChildren(item.create)
          inventoryChanged = true
        } else if (item.update) {
          const { service, expectedRevision } = item.update
          const updated = this.connection.prepare(`
            UPDATE services SET
              name = ?, container_name = ?, docker_image = ?, description = ?, application_url = ?,
              status = ?, host_id = ?, internal_url = ?, network = ?, exposure = ?, notes = ?,
              revision = revision + 1, updated_at = ?
            WHERE id = ? AND revision = ?
          `).run(
            service.name, service.containerName, service.dockerImage, service.description, service.applicationUrl,
            service.status, service.hostId ?? null, service.internalUrl, service.network, service.exposure,
            service.notes, service.updatedAt, service.id, expectedRevision,
          )
          if (updated.changes !== 1) throw new PortainerSyncConflictError('PORTAINER_SYNC_STALE')
          this.replaceServiceChildren(service)
          inventoryChanged = true
        }
        const serviceId = item.create?.id ?? item.update?.service.id ?? item.serviceId
        if (!serviceId) throw new InventoryValidationError('A sync service entry requires a service identity')
        bindContainer.run(sourceId, item.environmentId, item.containerId, serviceId, sourceAt)
        if (item.replacesIdentity && item.replacesIdentity !== item.identity) {
          // A container kept its engine ID but was renamed: move the record
          // instead of leaving a permanent "missing" row under the old name.
          this.connection.prepare(
            'DELETE FROM portainer_sync_services WHERE origin = ? AND environment_id = ? AND identity = ?',
          ).run(plan.origin, item.environmentId, item.replacesIdentity)
        }
        recordContainer.run(plan.origin, item.environmentId, item.identity, item.containerId, serviceId, item.observed, sourceAt)
      }

      const upsertObservation = this.connection.prepare(`
        INSERT INTO service_observations
          (service_id, source, container_present, ports, mounts, network, last_seen_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(service_id) DO UPDATE SET
          source = excluded.source,
          container_present = excluded.container_present,
          ports = excluded.ports,
          mounts = excluded.mounts,
          network = excluded.network,
          last_seen_at = excluded.last_seen_at,
          updated_at = excluded.updated_at
      `)
      for (const item of plan.observations) {
        upsertObservation.run(
          item.serviceId, item.source, item.containerPresent ? 1 : 0, item.ports, item.mounts, item.network,
          item.lastSeenAt ?? null, plan.attemptedAt,
        )
      }

      const markMissing = this.connection.prepare(`
        UPDATE portainer_sync_services SET missing_since = COALESCE(missing_since, ?)
        WHERE origin = ? AND environment_id = ? AND identity = ?
      `)
      for (const item of plan.missing) markMissing.run(sourceAt, plan.origin, item.environmentId, item.identity)

      this.connection.prepare(`
        INSERT INTO portainer_sync_state
          (origin, last_attempt_at, last_success_at, last_error, consecutive_failures, next_attempt_at, summary_json)
        VALUES (?, ?, ?, '', 0, ?, ?)
        ON CONFLICT(origin) DO UPDATE SET
          last_attempt_at = excluded.last_attempt_at,
          last_success_at = excluded.last_success_at,
          last_error = '',
          consecutive_failures = 0,
          next_attempt_at = excluded.next_attempt_at,
          summary_json = excluded.summary_json
      `).run(plan.origin, plan.attemptedAt, plan.attemptedAt, plan.nextAttemptAt, JSON.stringify(plan.summary))

      let nextRevision = revision
      if (inventoryChanged) {
        if (revision === Number.MAX_SAFE_INTEGER) throw new Error('Inventory revision cannot be incremented safely')
        nextRevision = revision + 1
        const updated = this.connection.prepare(`
          UPDATE application_metadata SET value = ? WHERE key = 'inventory_revision' AND value = ?
        `).run(String(nextRevision), storedValue)
        if (updated.changes !== 1) throw new PortainerSyncConflictError('PORTAINER_SYNC_STALE')
      }
      return { inventoryRevision: nextRevision, summary: plan.summary }
    })()
  }

  replaceInventory(
    hosts: NewInventoryHost[],
    services: NewInventoryService[],
    expectedRevision: number,
  ): number {
    return this.connection.transaction(() => {
      const { revision, storedValue } = this.readInventoryRevision()
      if (revision !== expectedRevision) throw new RestoreConflictError('RESTORE_PREVIEW_STALE')
      if (revision === Number.MAX_SAFE_INTEGER) throw new Error('Inventory revision cannot be incremented safely')

      this.connection.prepare('DELETE FROM portainer_sources').run()
      this.connection.prepare('DELETE FROM service_dependencies').run()
      this.connection.prepare('DELETE FROM service_ports').run()
      this.connection.prepare('DELETE FROM service_paths').run()
      this.connection.prepare('DELETE FROM services').run()
      this.connection.prepare('DELETE FROM hosts').run()

      const insertHost = this.connection.prepare(`
        INSERT INTO hosts (
          id, name, type, ip_address, operating_system, notes, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      `)
      for (const host of hosts) {
        insertHost.run(host.id, host.name, host.type, host.ipAddress, host.operatingSystem,
          host.notes, host.createdAt, host.updatedAt)
      }
      for (const service of services) this.insertService(service)
      for (const service of services) this.replaceServiceChildren(service)

      const nextRevision = revision + 1
      const updated = this.connection.prepare(`
        UPDATE application_metadata SET value = ?
        WHERE key = 'inventory_revision' AND value = ?
      `).run(String(nextRevision), storedValue)
      if (updated.changes !== 1) throw new RestoreConflictError('RESTORE_PREVIEW_STALE')
      return nextRevision
    })()
  }

  private readInventoryRevision(): { revision: number; storedValue: string } {
    const value = this.connection
      .prepare("SELECT value FROM application_metadata WHERE key = 'inventory_revision'")
      .pluck()
      .get()
    if (typeof value !== 'string' || !/^\d+$/.test(value)) {
      throw new Error('Inventory revision metadata is missing or invalid')
    }
    const revision = Number(value)
    if (!Number.isFinite(revision) || !Number.isSafeInteger(revision) || revision < 0) {
      throw new Error('Inventory revision metadata is missing or invalid')
    }
    return { revision, storedValue: value }
  }

  listHosts(): InventoryHost[] {
    return (this.connection.prepare('SELECT * FROM hosts ORDER BY name COLLATE NOCASE, id').all() as HostRow[]).map(mapHost)
  }

  getHost(id: string): InventoryHost | undefined {
    const row = this.connection.prepare('SELECT * FROM hosts WHERE id = ?').get(id) as HostRow | undefined
    return row && mapHost(row)
  }

  createHost(host: NewInventoryHost): InventoryHost {
    validateHost(host)
    return this.mutate(() => {
      this.connection.prepare(`
        INSERT INTO hosts (
          id, name, type, ip_address, operating_system, notes, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(
        host.id,
        host.name,
        host.type,
        host.ipAddress,
        host.operatingSystem,
        host.notes,
        host.createdAt,
        host.updatedAt,
      )
      return this.requireHost(host.id)
    })
  }

  updateHost(host: Omit<InventoryHost, 'revision'>, expectedRevision: number): InventoryHost {
    validateHost(host)
    validateRevision(expectedRevision)
    return this.mutate(() => {
      const result = this.connection.prepare(`
        UPDATE hosts SET
          name = ?, type = ?, ip_address = ?, operating_system = ?, notes = ?,
          revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ?
      `).run(
        host.name,
        host.type,
        host.ipAddress,
        host.operatingSystem,
        host.notes,
        host.updatedAt,
        host.id,
        expectedRevision,
      )
      this.assertUpdated(result.changes, 'host', host.id, expectedRevision)
      return this.requireHost(host.id)
    })
  }

  deleteHost(id: string, expectedRevision: number): void {
    validateId(id)
    validateRevision(expectedRevision)
    this.mutate(() => {
      const result = this.connection
        .prepare('DELETE FROM hosts WHERE id = ? AND revision = ?')
        .run(id, expectedRevision)
      this.assertUpdated(result.changes, 'host', id, expectedRevision)
    })
  }

  listServices(): InventoryService[] {
    const rows = this.connection
      .prepare('SELECT * FROM services ORDER BY name COLLATE NOCASE, id')
      .all() as ServiceRow[]
    return rows.map((row) => this.hydrateService(row))
  }

  getService(id: string): InventoryService | undefined {
    const row = this.connection.prepare('SELECT * FROM services WHERE id = ?').get(id) as
      | ServiceRow
      | undefined
    return row && this.hydrateService(row)
  }

  createService(service: NewInventoryService): InventoryService {
    validateService(service)
    return this.mutate(() => {
      this.insertService(service)
      this.replaceServiceChildren(service)
      return this.requireService(service.id)
    })
  }

  updateService(
    service: Omit<InventoryService, 'revision'>,
    expectedRevision: number,
  ): InventoryService {
    validateService(service)
    validateRevision(expectedRevision)
    return this.mutate(() => {
      const result = this.connection.prepare(`
        UPDATE services SET
          name = ?, container_name = ?, docker_image = ?, description = ?, application_url = ?,
          status = ?, host_id = ?, internal_url = ?, network = ?, exposure = ?, notes = ?,
          revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ?
      `).run(
        service.name,
        service.containerName,
        service.dockerImage,
        service.description,
        service.applicationUrl,
        service.status,
        service.hostId ?? null,
        service.internalUrl,
        service.network,
        service.exposure,
        service.notes,
        service.updatedAt,
        service.id,
        expectedRevision,
      )
      this.assertUpdated(result.changes, 'service', service.id, expectedRevision)
      this.replaceServiceChildren(service)
      return this.requireService(service.id)
    })
  }

  /**
   * Apply a reviewed set of classification changes atomically. Every service is
   * matched on its previewed revision and on the exact previous values, so a
   * concurrent manual edit or a stale preview fails the whole transaction.
   */
  applyServiceClassificationUpdates(
    updates: ServiceClassificationUpdate[],
    expectedInventoryRevision: number,
  ): number {
    if (!updates.length) return 0
    return this.mutate(() => {
      const { revision } = this.readInventoryRevision()
      if (revision !== expectedInventoryRevision) {
        throw new InventoryConflictError('The inventory changed after preview.')
      }
      const statement = this.connection.prepare(`
        UPDATE services SET
          application_url = ?, exposure = ?, revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ? AND application_url = ? AND exposure = ?
      `)
      for (const update of updates) {
        const result = statement.run(
          update.applicationUrl,
          update.exposure,
          this.now(),
          update.id,
          update.expectedRevision,
          update.expectedApplicationUrl,
          update.expectedExposure,
        )
        if (result.changes !== 1) {
          throw new InventoryConflictError('A matched service changed after preview.')
        }
      }
      return updates.length
    })
  }

  deleteService(id: string, expectedRevision: number): void {    validateId(id)
    validateRevision(expectedRevision)
    this.mutate(() => {
      const dependentIds = this.connection
        .prepare('SELECT service_id FROM service_dependencies WHERE dependency_id = ?')
        .pluck()
        .all(id) as string[]
      const result = this.connection
        .prepare('DELETE FROM services WHERE id = ? AND revision = ?')
        .run(id, expectedRevision)
      this.assertUpdated(result.changes, 'service', id, expectedRevision)
      const touchDependent = this.connection.prepare(`
        UPDATE services SET revision = revision + 1, updated_at = ? WHERE id = ?
      `)
      for (const dependentId of dependentIds) touchDependent.run(this.now(), dependentId)
    })
  }

  private mutate<T>(operation: () => T): T {
    return this.connection.transaction(() => {
      const { revision: currentRevision, storedValue } = this.readInventoryRevision()
      if (currentRevision === Number.MAX_SAFE_INTEGER) {
        throw new Error('Inventory revision cannot be incremented safely')
      }
      const result = operation()
      const revisionUpdate = this.connection.prepare(`
        UPDATE application_metadata
        SET value = ?
        WHERE key = 'inventory_revision' AND value = ?
      `).run(String(currentRevision + 1), storedValue)
      if (revisionUpdate.changes !== 1) {
        throw new Error('Inventory revision changed during the transaction')
      }
      return result
    })()
  }

  private insertService(service: NewInventoryService): void {
    this.connection.prepare(`
      INSERT INTO services (
        id, name, container_name, docker_image, description, application_url, status, host_id,
        internal_url, network, exposure, notes, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      service.id,
      service.name,
      service.containerName,
      service.dockerImage,
      service.description,
      service.applicationUrl,
      service.status,
      service.hostId ?? null,
      service.internalUrl,
      service.network,
      service.exposure,
      service.notes,
      service.createdAt,
      service.updatedAt,
    )
  }

  private replaceServiceChildren(service: NewInventoryService | Omit<InventoryService, 'revision'>): void {
    this.connection.prepare('DELETE FROM service_dependencies WHERE service_id = ?').run(service.id)
    this.connection.prepare('DELETE FROM service_ports WHERE service_id = ?').run(service.id)
    this.connection.prepare('DELETE FROM service_paths WHERE service_id = ?').run(service.id)

    const insertPort = this.connection.prepare(`
      INSERT INTO service_ports (
        id, service_id, position, host_port, container_port, protocol, description
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    service.ports.forEach((port, position) => {
      insertPort.run(
        port.id,
        service.id,
        position,
        port.hostPort ?? null,
        port.containerPort ?? null,
        port.protocol,
        port.description,
      )
    })

    const insertPath = this.connection.prepare(`
      INSERT INTO service_paths (
        id, service_id, position, host_path, container_path, purpose, read_only
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    service.paths.forEach((path, position) => {
      insertPath.run(
        path.id,
        service.id,
        position,
        path.hostPath,
        path.containerPath,
        path.purpose,
        path.readOnly ? 1 : 0,
      )
    })

    const insertDependency = this.connection.prepare(`
      INSERT INTO service_dependencies (service_id, dependency_id, position)
      VALUES (?, ?, ?)
    `)
    service.dependencyIds.forEach((dependencyId, position) => {
      insertDependency.run(service.id, dependencyId, position)
    })
  }

  private hydrateService(row: ServiceRow): InventoryService {
    const ports = this.connection.prepare(`
      SELECT id, host_port, container_port, protocol, description
      FROM service_ports WHERE service_id = ? ORDER BY position
    `).all(row.id) as Array<{
      id: string
      host_port: number | null
      container_port: number | null
      protocol: InventoryPort['protocol']
      description: string
    }>
    const paths = this.connection.prepare(`
      SELECT id, host_path, container_path, purpose, read_only
      FROM service_paths WHERE service_id = ? ORDER BY position
    `).all(row.id) as Array<{
      id: string
      host_path: string
      container_path: string
      purpose: string
      read_only: 0 | 1
    }>
    const dependencyIds = this.connection.prepare(`
      SELECT dependency_id FROM service_dependencies WHERE service_id = ? ORDER BY position
    `).pluck().all(row.id) as string[]
    const observation = this.observationFor(row.id)
    return {
      id: row.id,
      name: row.name,
      containerName: row.container_name,
      dockerImage: row.docker_image,
      description: row.description,
      applicationUrl: row.application_url,
      status: row.status,
      ...(row.host_id ? { hostId: row.host_id } : {}),
      internalUrl: row.internal_url,
      ports: ports.map((port) => ({
        id: port.id,
        ...(port.host_port === null ? {} : { hostPort: port.host_port }),
        ...(port.container_port === null ? {} : { containerPort: port.container_port }),
        protocol: port.protocol,
        description: port.description,
      })),
      paths: paths.map(mapPath),
      network: row.network,
      exposure: row.exposure,
      dependencyIds,
      notes: row.notes,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(observation ? { observation } : {}),
    }
  }

  private observationFor(serviceId: string): ServiceObservation | undefined {
    const row = this.connection.prepare(`
      SELECT source, container_present, ports, mounts, network, last_seen_at, updated_at
      FROM service_observations WHERE service_id = ?
    `).get(serviceId) as {
      source: ServiceObservation['source']; container_present: 0 | 1
      ports: ServiceObservation['ports']; mounts: ServiceObservation['mounts']; network: ServiceObservation['network']
      last_seen_at: string | null; updated_at: string
    } | undefined
    if (!row) return undefined
    return {
      source: row.source,
      containerPresent: row.container_present === 1,
      ports: row.ports,
      mounts: row.mounts,
      network: row.network,
      ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
      updatedAt: row.updated_at,
    }
  }

  private requireHost(id: string): InventoryHost {
    const host = this.getHost(id)
    if (!host) throw new InventoryNotFoundError(`Host ${id} does not exist`)
    return host
  }

  private requireService(id: string): InventoryService {
    const service = this.getService(id)
    if (!service) throw new InventoryNotFoundError(`Service ${id} does not exist`)
    return service
  }

  private assertUpdated(
    changes: number,
    kind: 'host' | 'service',
    id: string,
    expectedRevision: number,
  ): void {
    if (changes === 1) return
    const exists = this.connection.prepare(`SELECT 1 FROM ${kind}s WHERE id = ?`).get(id)
    if (!exists) throw new InventoryNotFoundError(`${capitalize(kind)} ${id} does not exist`)
    throw new InventoryConflictError(
      `${capitalize(kind)} ${id} is not at revision ${expectedRevision}`,
    )
  }
}

function mapHost(row: HostRow): InventoryHost {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    ipAddress: row.ip_address,
    operatingSystem: row.operating_system,
    notes: row.notes,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapPath(row: {
  id: string
  host_path: string
  container_path: string
  purpose: string
  read_only: 0 | 1
}): InventoryPath {
  return {
    id: row.id,
    hostPath: row.host_path,
    containerPath: row.container_path,
    purpose: row.purpose,
    readOnly: row.read_only === 1,
  }
}

function parseSummary(value: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1])),
    )
  } catch {
    return {}
  }
}

function validateHost(host: NewInventoryHost | Omit<InventoryHost, 'revision'>): void {
  validateId(host.id)
  validateRequiredName(host.name, 'Host')
  validateTimestamp(host.createdAt, 'createdAt')
  validateTimestamp(host.updatedAt, 'updatedAt')
  if (!hostTypes.includes(host.type)) throw new InventoryValidationError('Invalid host type')
}

function validateService(
  service: NewInventoryService | Omit<InventoryService, 'revision'>,
): void {
  validateId(service.id)
  validateRequiredName(service.name, 'Service')
  validateTimestamp(service.createdAt, 'createdAt')
  validateTimestamp(service.updatedAt, 'updatedAt')
  if (!serviceStatuses.includes(service.status)) {
    throw new InventoryValidationError('Invalid service status')
  }
  if (!exposures.includes(service.exposure)) {
    throw new InventoryValidationError('Invalid service exposure')
  }
  if (service.hostId !== undefined) validateId(service.hostId)
  if (new Set(service.dependencyIds).size !== service.dependencyIds.length) {
    throw new InventoryValidationError('Service dependencies must be unique')
  }
  if (service.dependencyIds.includes(service.id)) {
    throw new InventoryValidationError('A service cannot depend on itself')
  }
  const portIds = new Set<string>()
  for (const port of service.ports) {
    validateId(port.id)
    if (portIds.has(port.id)) throw new InventoryValidationError('Service port IDs must be unique')
    portIds.add(port.id)
    if (!portProtocols.includes(port.protocol)) {
      throw new InventoryValidationError('Invalid port protocol')
    }
    validatePortNumber(port.hostPort, 'hostPort')
    validatePortNumber(port.containerPort, 'containerPort')
    if (port.hostPort === undefined && port.containerPort === undefined) {
      throw new InventoryValidationError('A service port must define at least one port number')
    }
  }
  const pathIds = new Set<string>()
  for (const path of service.paths) {
    validateId(path.id)
    if (pathIds.has(path.id)) throw new InventoryValidationError('Service path IDs must be unique')
    pathIds.add(path.id)
    if (!path.hostPath.trim() && !path.containerPath.trim() && !path.purpose.trim()) {
      throw new InventoryValidationError('A service path cannot be blank')
    }
  }
}

function validateId(id: string): void {
  if (!id.trim()) throw new InventoryValidationError('ID must not be blank')
}

function validateRequiredName(name: string, kind: string): void {
  if (!name.trim()) throw new InventoryValidationError(`${kind} name must not be blank`)
}

function validateTimestamp(value: string, field: string): void {
  if (Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new InventoryValidationError(`${field} must be an ISO timestamp`)
  }
}

function validateRevision(revision: number): void {
  if (!Number.isInteger(revision) || revision < 1) {
    throw new InventoryValidationError('Expected revision must be a positive integer')
  }
}

function validatePortNumber(value: number | undefined, field: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 65_535)) {
    throw new InventoryValidationError(`${field} must be an integer between 1 and 65535`)
  }
}

function capitalize(value: string): string {
  return value[0].toUpperCase() + value.slice(1)
}
