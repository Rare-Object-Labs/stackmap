import { randomUUID } from 'node:crypto'
import type { InventoryPath, InventoryPort, InventoryService, NewInventoryService } from './inventory.js'
import {
  mapEnvironment,
  type DockerComposeMetadata,
  type DockerContainer,
  type PortainerEndpoint,
  type PortainerHostCandidate,
  type PortainerServiceCandidate,
  type PreviewClient,
} from './portainer.js'
import type {
  PortainerSyncObservation,
  PortainerSyncPlan,
  PortainerSyncServiceSelection,
  PortainerSyncState,
  SqliteInventoryRepository,
} from './repository.js'

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000
const DEFAULT_BACKOFF_MS = 5 * 60 * 1000
const MAX_BACKOFF_MS = 60 * 60 * 1000
const MAX_IDENTITY_LENGTH = 255

const SENSITIVE_HOST_PATH = /(^|[\\/])(\.secrets?|secrets?|credentials?|\.env[^\\/]*|[^\\/]*(password|passwd|token|api[-_]?key|private[-_]?key|id_rsa|id_ed25519|\.pem|\.key))(\\|\/|$)/i
const DOCKER_SOCKET = /docker\.sock$/

export type DiscoverySyncErrorCode =
  | `${string}_SYNC_BUSY`
  | `${string}_SYNC_FAILED`
  | `${string}_SYNC_STALE`
  | `${string}_SYNC_REQUEST_INVALID`

export class DiscoverySyncError extends Error {
  constructor(public readonly code: DiscoverySyncErrorCode, message: string) { super(message) }
}

/**
 * A provider-neutral discovery source for reconciliation. Portainer wraps a
 * PortainerClient; Docker wraps one DockerEngineClient per operator target.
 */
export interface DiscoverySyncSource {
  client: PreviewClient
  token: string
  origin: string
  label: string
  codePrefix: string
  environmentFilter?: (environment: PortainerEndpoint) => boolean
}

export interface DiscoverySyncStatus {
  enabled: boolean
  running: boolean
  intervalMs: number
  lastAttemptAt?: string
  lastSuccessAt?: string
  lastError: string
  consecutiveFailures: number
  nextAttemptAt?: string
  backoffMs: number
  summary: Record<string, number>
}

interface ObservedSnapshot {
  /**
   * True only for snapshots written by the authoritative source. Non-owner
   * runs never claim provenance, so an empty record cannot hide an older
   * applied snapshot.
   */
  applied?: boolean
  /** When the applied values were written (independent of last-seen presence). */
  appliedAt?: string
  /** Exact values this source last wrote for scalar fields. */
  appliedFields?: Partial<Record<'dockerImage' | 'network' | 'status', string>>
  dockerImage: string
  network: string
  status: InventoryService['status']
  dependencyState?: DependencyState
  dependencyIds?: string[]
  ports: InventoryPort[]
  paths: InventoryPath[]
}

type DependencyState = 'none' | 'unknown' | 'explicit'
type DependencyDiscovery = { state: DependencyState; targetIds: string[] }

export interface DiscoverySyncOptions {
  now?: () => number
  intervalMs?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
}

/**
 * Opt-in, read-only provider reconciliation. Discovery is completed for every
 * environment before a single transactional plan is applied; any failure leaves
 * inventory untouched. Services are never deleted or retired, and fields that a
 * user has changed since the last observed value are preserved.
 *
 * The persisted plan/state shapes are still named Portainer* in the repository
 * module; they are provider-neutral keyed rows (origin + environment).
 */
export class DiscoverySyncService {
  private readonly now: () => number
  private readonly intervalMs: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private timer?: ReturnType<typeof setTimeout>
  private running = false
  private state: PortainerSyncState

  constructor(
    private readonly source: DiscoverySyncSource,
    private readonly repository: SqliteInventoryRepository,
    options: DiscoverySyncOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BACKOFF_MS
    this.maxBackoffMs = options.maxBackoffMs ?? MAX_BACKOFF_MS
    this.state = this.repository.portainerSyncState(this.source.origin) ?? {
      lastError: '',
      consecutiveFailures: 0,
      summary: {},
    }
  }

  status(): DiscoverySyncStatus {
    return {
      enabled: true,
      running: this.running,
      intervalMs: this.intervalMs,
      ...(this.state.lastAttemptAt ? { lastAttemptAt: this.state.lastAttemptAt } : {}),
      ...(this.state.lastSuccessAt ? { lastSuccessAt: this.state.lastSuccessAt } : {}),
      lastError: this.state.lastError,
      consecutiveFailures: this.state.consecutiveFailures,
      ...(this.state.nextAttemptAt ? { nextAttemptAt: this.state.nextAttemptAt } : {}),
      backoffMs: this.backoffFor(this.state.consecutiveFailures),
      summary: this.state.summary,
    }
  }

  start(): void {
    if (this.timer) return
    this.schedule(this.delayUntilNextAttempt())
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  async syncNow(): Promise<DiscoverySyncStatus> {
    if (this.running) throw new DiscoverySyncError(`${this.source.codePrefix}_SYNC_BUSY`, `A ${this.source.label} sync is already running.`)
    this.running = true
    this.stop()
    const attemptedAt = new Date(this.now()).toISOString()
    try {
      const plan = await this.buildPlan(attemptedAt)
      this.repository.applyPortainerSync(plan)
      this.state = {
        lastAttemptAt: attemptedAt,
        lastSuccessAt: attemptedAt,
        lastError: '',
        consecutiveFailures: 0,
        nextAttemptAt: plan.nextAttemptAt,
        summary: plan.summary,
      }
      // Report the just-finished run: running is cleared before finally schedules the
      // next attempt, so a successful "Sync now" response re-enables the action.
      this.running = false
      return this.status()
    } catch (error) {
      const failures = this.state.consecutiveFailures + 1
      const nextAttemptAt = new Date(this.now() + this.backoffFor(failures)).toISOString()
      const message = error instanceof Error ? error.message : `${this.source.label} synchronization failed.`
      this.repository.recordPortainerSyncFailure(this.source.origin, {
        attemptedAt,
        error: message,
        consecutiveFailures: failures,
        nextAttemptAt,
      })
      this.state = {
        ...this.state,
        lastAttemptAt: attemptedAt,
        lastError: message,
        consecutiveFailures: failures,
        nextAttemptAt,
      }
      throw error instanceof DiscoverySyncError
        ? error
        : new DiscoverySyncError(`${this.source.codePrefix}_SYNC_FAILED`, message)
    } finally {
      this.running = false
      this.schedule(this.delayUntilNextAttempt())
    }
  }

  private async buildPlan(attemptedAt: string): Promise<PortainerSyncPlan> {
    const inventory = this.repository.inventorySnapshot()
    const bindings = this.repository.portainerBindings(this.source.origin)
    const records = this.repository.portainerSyncRecords(this.source.origin)
    const allRecords = this.repository.syncSourceRecords()
    // One authoritative writer per service per cycle: the origin with the most
    // recent observation wins; ties break deterministically (Portainer before
    // Docker, then lexical origin). Non-owners never write fields or the
    // service-level observation row, so a source cannot erase another source's
    // evidence.
    const latestByService = new Map<string, { origin: string; lastSeenAt: string }>()
    for (const item of allRecords) {
      if (!item.serviceId) continue
      const current = latestByService.get(item.serviceId)
      if (!current || item.lastSeenAt > current.lastSeenAt || (item.lastSeenAt === current.lastSeenAt && preferOrigin(item.origin, current.origin))) {
        latestByService.set(item.serviceId, { origin: item.origin, lastSeenAt: item.lastSeenAt })
      }
    }
    const ownsService = (serviceId: string, observedNow: boolean): boolean => {
      const latest = latestByService.get(serviceId)
      if (!latest) return true
      if (!observedNow) return latest.origin === this.source.origin
      if (attemptedAt > latest.lastSeenAt) return true
      if (attemptedAt < latest.lastSeenAt) return false
      if (latest.origin === this.source.origin) return true
      return preferOrigin(this.source.origin, latest.origin)
    }
    // Field ownership considers only the exact snapshot a source last applied.
    // Historical observations (especially from non-owners) are not ownership.
    const appliedByService = new Map<string, Array<{ appliedAt: string; origin: string; snapshot: ObservedSnapshot }>>()
    for (const item of allRecords) {
      if (!item.serviceId) continue
      const snapshot = parseObserved(item.observed)
      if (!snapshot?.applied) continue
      // Presence timestamps refresh on every observation; application time is
      // the only valid ordering for field ownership.
      const list = appliedByService.get(item.serviceId) ?? []
      list.push({ appliedAt: snapshot.appliedAt ?? item.lastSeenAt, origin: item.origin, snapshot })
      appliedByService.set(item.serviceId, list)
    }
    const byApplication = (a: { appliedAt: string; origin: string }, b: { appliedAt: string; origin: string }) =>
      a.appliedAt === b.appliedAt ? (preferOrigin(a.origin, b.origin) ? -1 : 1) : (a.appliedAt > b.appliedAt ? -1 : 1)
    const appliedSnapshotFor = (serviceId: string): ObservedSnapshot | undefined =>
      [...(appliedByService.get(serviceId) ?? [])].sort(byApplication)[0]?.snapshot
    // Every source's applied evidence for a service, so foreign rows and edges
    // are preserved and only their owner can clear them.
    const allAppliedFor = (serviceId: string) => {
      const ports = new Map<string, InventoryPort>()
      const paths = new Map<string, InventoryPath>()
      const dependencyIds = new Set<string>()
      for (const { snapshot } of [...(appliedByService.get(serviceId) ?? [])].sort(byApplication)) {
        for (const port of snapshot.ports) if (!ports.has(port.id)) ports.set(port.id, port)
        for (const item of snapshot.paths) if (!paths.has(item.id)) paths.set(item.id, item)
        for (const id of snapshot.dependencyIds ?? []) dependencyIds.add(id)
      }
      return { ports: [...ports.values()], paths: [...paths.values()], dependencyIds: [...dependencyIds] }
    }
    // Current presence claim per service from every other source. A record
    // without missingSince is a presence (or unknown/stale) claim and suppresses
    // absence; only explicit missing records allow another source to assert it.
    const otherSourcePresent = new Set<string>()
    for (const item of allRecords) {
      if (!item.serviceId || item.origin === this.source.origin) continue
      if (item.missingSince === undefined) otherSourcePresent.add(item.serviceId)
    }
    const crossBindings = this.repository.containerServiceBindings()
    const crossBindingById = new Map(crossBindings.filter((item) => item.serviceIds.length === 1).map((item) => [item.containerId, item.serviceIds[0]]))
    const ambiguousContainerIds = new Set(crossBindings.filter((item) => item.serviceIds.length > 1).map((item) => item.containerId))
    const environments = (await this.source.client.environments(this.source.token)).filter(this.source.environmentFilter ?? (() => true))

    const discovered: Array<{ environment: PortainerEndpoint; containers: DockerContainer[]; mapped: ReturnType<typeof mapEnvironment> }> = []
    for (const environment of environments) {
      const [info, version, containers] = await Promise.all([
        this.source.client.info(environment.id, this.source.token),
        this.source.client.version(environment.id, this.source.token),
        this.source.client.containers(environment.id, this.source.token),
      ])
      discovered.push({
        environment,
        containers,
        mapped: mapEnvironment(environment, info, version, containers, inventory, bindings),
      })
    }

    const now = new Date(this.now()).toISOString()
    const hosts: PortainerSyncPlan['hosts'] = []
    const services: PortainerSyncServiceSelection[] = []
    const observations: PortainerSyncPlan['observations'] = []
    const matchedServiceIds = new Set<string>()
    const missing: PortainerSyncPlan['missing'] = []
    const reconciledEnvironmentIds = new Set<number>()
    const seen = new Set<string>()
    const summary = {
      environments: discovered.length,
      containers: discovered.reduce((total, item) => total + item.containers.length, 0),
      createdHosts: 0,
      createdServices: 0,
      updatedServices: 0,
      unchangedServices: 0,
      missingContainers: 0,
      manualFieldsPreserved: 0,
      conflicts: 0,
      secretMountsSkipped: 0,
      namedVolumesSkipped: 0,
      warnings: 0,
      hostConflicts: 0,
      stoppedContainers: discovered.reduce((total, item) => total + item.containers.filter((container) => !['running', 'restarting'].includes(container.state.toLowerCase())).length, 0),
      dependencyLinks: 0,
      dependencyNone: 0,
      dependencyUnknown: 0,
      unknownContainers: 0,
    }

    for (const { environment, containers, mapped } of discovered) {
      if (containers.length === 0) { reconciledEnvironmentIds.add(environment.id); continue }
      const hostId = this.resolveHost(environment.id, mapped.host, inventory, bindings, hosts, summary)
      if (!hostId) continue
      reconciledEnvironmentIds.add(environment.id)
      const containersById = new Map(containers.map((container) => [container.id, container]))
      const composeTargets = new Map<string, string[]>()
      for (const container of containers) {
        if (!container.compose) continue
        const key = `${container.compose.project}\0${container.compose.service}`
        composeTargets.set(key, [...(composeTargets.get(key) ?? []), container.id])
      }
      const boundByContainerId = new Map<string, string>()
      for (const record of records) if (record.serviceId) boundByContainerId.set(record.containerId, record.serviceId)
      for (const bound of bindings.containers) if (bound.serviceId) boundByContainerId.set(bound.containerId, bound.serviceId)
      // Container IDs are engine-global. Reuse a binding made by another
      // configured source (for example a Portainer import or sync) so Docker and
      // Portainer reconcile one service instead of creating duplicates when a
      // container is renamed or its compose service name changes.
      for (const [containerId, serviceId] of crossBindingById) {
        if (!boundByContainerId.has(containerId)) boundByContainerId.set(containerId, serviceId)
      }
      for (const candidate of mapped.services) {
        const identity = normalizeIdentity(candidate.containerName, candidate.containerId)
        const raw = containersById.get(candidate.containerId)
        // A rename keeps the engine container ID: adopt the existing record so
        // the old identity does not linger as permanently missing.
        const record = records.find((item) => item.environmentId === environment.id && item.identity === identity)
          ?? records.find((item) => item.environmentId === environment.id && item.containerId === candidate.containerId)
        seen.add(`${environment.id}\0${identity}`)
        if (record) seen.add(`${environment.id}\0${record.identity}`)
        const binding = bindings.containers.find((item) => item.environmentId === environment.id && item.containerId === candidate.containerId)
        let existing = record?.serviceId
          ? inventory.services.find((item) => item.id === record.serviceId)
          : binding?.serviceId
            ? inventory.services.find((item) => item.id === binding.serviceId)
            : undefined
        if (!existing) {
          const crossSource = crossBindingById.get(candidate.containerId)
          if (crossSource) {
            const match = inventory.services.find((item) => item.id === crossSource)
            // Adopt only when the verified host agrees; a stale or foreign
            // mapping must not merge records across hosts.
            if (match && match.hostId !== hostId) { summary.conflicts += 1; continue }
            existing = match
          } else if (ambiguousContainerIds.has(candidate.containerId)) {
            // Sources disagree about which service owns this container ID.
            summary.conflicts += 1
            continue
          }
        }
        if (!existing) {
          // Identity is host-scoped: the same container name on a different
          // verified host is a separate service. Contradictory duplicates on
          // this host fail closed.
          const onHost = inventory.services.filter((item) => item.hostId === hostId && item.containerName.trim().toLowerCase() === identity)
          if (onHost.length === 1) existing = onHost[0]
          else if (onHost.length > 1) { summary.conflicts += 1; continue }
        }

        let serviceId: string
        let wroteObservation = false
        const dependency = resolveDependencies(raw?.compose, composeTargets, boundByContainerId)
        const portsObservable = raw !== undefined && ['running', 'restarting'].includes(raw.state.trim().toLowerCase()) && !raw.networks.includes('host')
        const replacesIdentity = record && record.identity !== identity ? { replacesIdentity: record.identity } : {}
        if (existing) {
          const previous = appliedSnapshotFor(existing.id)
          const ownPrevious = record ? parseObserved(record.observed) : undefined
          if (ownsService(existing.id, true)) {
            const reconciled = reconcile(existing, candidate, previous, ownPrevious?.applied ? ownPrevious : undefined, allAppliedFor(existing.id), now, dependency, portsObservable)
            const observed = JSON.stringify(observedSnapshot(reconciled.service, dependency, reconciled.observedDependencyIds, reconciled.appliedPorts, reconciled.appliedPaths, reconciled.appliedFields, reconciled.appliedAt))
            services.push({
              environmentId: environment.id,
              identity,
              ...replacesIdentity,
              containerId: candidate.containerId,
              serviceId: existing.id,
              ...(reconciled.changed ? { update: { service: reconciled.service, expectedRevision: existing.revision } } : {}),
              observed,
            })
            summary.manualFieldsPreserved += reconciled.manual
            summary.conflicts += reconciled.conflicts
            summary.secretMountsSkipped += reconciled.secretMounts
            if (reconciled.changed) summary.updatedServices += 1
            else summary.unchangedServices += 1
            wroteObservation = true
          } else {
            // Another source is the authoritative observer this cycle. Update
            // only this source's presence record; never claim fields or the
            // service-level observation row.
            services.push({
              environmentId: environment.id,
              identity,
              ...replacesIdentity,
              containerId: candidate.containerId,
              serviceId: existing.id,
              observed: record?.observed ?? JSON.stringify({
                dockerImage: '', network: '', status: existing.status, ports: [], paths: [], dependencyIds: [],
              } satisfies ObservedSnapshot),
            })
            summary.unchangedServices += 1
          }
          serviceId = existing.id
        } else {
          const created = createService(candidate, hostId, now)
          created.dependencyIds = dependency.state === 'explicit' ? dependency.targetIds.filter((id) => id !== created.id) : []
          inventory.services.push({ ...created, revision: 1 })
          services.push({
            environmentId: environment.id,
            identity,
            containerId: candidate.containerId,
            create: created,
            observed: JSON.stringify(observedSnapshot(created, dependency, created.dependencyIds, created.ports, created.paths, {
              ...(created.dockerImage ? { dockerImage: created.dockerImage } : {}),
              ...(created.network ? { network: created.network } : {}),
              status: created.status,
            }, now)),
          })
          summary.createdServices += 1
          summary.secretMountsSkipped += candidate.paths.filter((item) => isSensitiveHostPath(item.hostPath)).length
          serviceId = created.id
          wroteObservation = true
        }
        boundByContainerId.set(candidate.containerId, serviceId)
        if (wroteObservation) {
          if (dependency.state === 'explicit') summary.dependencyLinks += dependency.targetIds.filter((id) => id !== serviceId).length
          else if (dependency.state === 'none') summary.dependencyNone += 1
          else summary.dependencyUnknown += 1
          observations.push({ serviceId, ...classifyObservation(raw, attemptedAt) })
        }
        matchedServiceIds.add(serviceId)
        summary.namedVolumesSkipped += candidate.warnings.filter(({ code }) => code === 'VOLUME_SKIPPED').length
        summary.warnings += candidate.warnings.length
      }
    }

    for (const record of records) {
      if (!reconciledEnvironmentIds.has(record.environmentId)) continue
      if (seen.has(`${record.environmentId}\0${record.identity}`)) continue
      missing.push({ environmentId: record.environmentId, identity: record.identity })
      summary.missingContainers += 1
    }

    // Absence is only asserted by the source that last observed the service and
    // only when no other source still holds a record or binding for it. A
    // vanished source must never erase another successful source's evidence,
    // and a failed or unknown source is not proof of absence.
    const absentServiceIds = new Set<string>()
    const absenceAllowed = (serviceId: string, environmentId: number): boolean => {
      // Only a complete, successful discovery of this environment can prove
      // absence. A source that was not returned, was skipped by a host
      // conflict, or had partial access leaves the state unknown.
      if (!reconciledEnvironmentIds.has(environmentId)) { summary.unknownContainers += 1; return false }
      if (!ownsService(serviceId, false)) return false
      // Another source still claims presence (or is stale/unknown). Only
      // explicit missing records from every other source allow absence.
      if (otherSourcePresent.has(serviceId)) { summary.unknownContainers += 1; return false }
      return true
    }
    for (const record of records) {
      if (!record.serviceId || matchedServiceIds.has(record.serviceId) || absentServiceIds.has(record.serviceId)) continue
      if (!inventory.services.some((item) => item.id === record.serviceId)) continue
      if (!absenceAllowed(record.serviceId, record.environmentId)) continue
      absentServiceIds.add(record.serviceId)
      observations.push({
        serviceId: record.serviceId,
        source: 'sync',
        containerPresent: false,
        ports: 'unknown',
        mounts: 'unknown',
        network: 'unknown',
        lastSeenAt: record.lastSeenAt,
      })
    }
    for (const bound of bindings.containers) {
      if (!bound.serviceId || matchedServiceIds.has(bound.serviceId) || absentServiceIds.has(bound.serviceId)) continue
      if (records.some((item) => item.serviceId === bound.serviceId)) continue
      if (!absenceAllowed(bound.serviceId, bound.environmentId)) continue
      absentServiceIds.add(bound.serviceId)
      observations.push({
        serviceId: bound.serviceId,
        source: 'legacy',
        containerPresent: false,
        ports: 'unknown',
        mounts: 'unknown',
        network: 'unknown',
      })
    }

    return {
      origin: this.source.origin,
      expectedRevision: inventory.revision,
      attemptedAt,
      nextAttemptAt: new Date(this.now() + this.intervalMs).toISOString(),
      hosts,
      services,
      observations,
      missing,
      summary,
    }
  }

  private resolveHost(
    environmentId: number,
    candidate: PortainerHostCandidate,
    inventory: ReturnType<SqliteInventoryRepository['inventorySnapshot']>,
    bindings: ReturnType<SqliteInventoryRepository['portainerBindings']>,
    hosts: PortainerSyncPlan['hosts'],
    summary: { createdHosts: number; hostConflicts: number },
  ): string | undefined {
    const bound = bindings.environments.find((item) => item.environmentId === environmentId)?.hostId
    if (bound && inventory.hosts.some((item) => item.id === bound)) return bound
    const byAddress = candidate.ipAddress
      ? inventory.hosts.filter((item) => item.ipAddress === candidate.ipAddress)
      : []
    const nameMatches = inventory.hosts.filter((item) => item.name.trim().toLowerCase() === candidate.name.trim().toLowerCase())
    // Address and name must not identify different hosts: that is ambiguous and
    // could create a duplicate host for the same engine.
    if (byAddress.length === 1 && nameMatches.length === 1 && byAddress[0].id !== nameMatches[0].id) {
      summary.hostConflicts += 1
      return undefined
    }
    if (byAddress.length === 1) {
      hosts.push({ environmentId, hostId: byAddress[0].id })
      return byAddress[0].id
    }
    if (byAddress.length > 1) {
      summary.hostConflicts += 1
      return undefined
    }
    if (nameMatches.length === 1) {
      hosts.push({ environmentId, hostId: nameMatches[0].id })
      return nameMatches[0].id
    }
    if (nameMatches.length > 1) {
      summary.hostConflicts += 1
      return undefined
    }
    hosts.push({ environmentId, host: candidate })
    summary.createdHosts += 1
    return candidate.id
  }

  private backoffFor(failures: number): number {
    if (failures <= 0) return 0
    return Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** (failures - 1))
  }

  private delayUntilNextAttempt(): number {
    if (!this.state.nextAttemptAt) return this.intervalMs
    return Math.max(1_000, Date.parse(this.state.nextAttemptAt) - this.now())
  }

  private schedule(delayMs: number): void {
    this.stop()
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.syncNow().catch(() => { /* state records the failure and schedules the backoff */ })
    }, delayMs)
    if (typeof this.timer === 'object' && 'unref' in this.timer) this.timer.unref()
  }
}

function normalizeIdentity(containerName: string, containerId: string): string {
  const name = containerName.trim().toLowerCase()
  return (name || containerId.trim().toLowerCase()).slice(0, MAX_IDENTITY_LENGTH)
}

/**
 * Deterministic cross-source precedence. Portainer is the richer source, then
 * Docker targets, then lexical origin order. Only used to break ties between
 * observations with the same timestamp.
 */
function preferOrigin(candidate: string, current: string): boolean {
  const rank = (origin: string) => origin.startsWith('docker:') ? 1 : 0
  const left = rank(candidate)
  const right = rank(current)
  return left < right || (left === right && candidate < current)
}

function isSensitiveHostPath(value: string): boolean {
  return SENSITIVE_HOST_PATH.test(value) || DOCKER_SOCKET.test(value)
}

function parseObserved(value: string): ObservedSnapshot | undefined {
  try {
    const parsed = JSON.parse(value) as ObservedSnapshot
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.ports) || !Array.isArray(parsed.paths)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

function samePort(left: InventoryPort, right: InventoryPort): boolean {
  return left.hostPort === right.hostPort && left.containerPort === right.containerPort && left.protocol === right.protocol
}

function samePortIdentity(left: InventoryPort, right: InventoryPort): boolean {
  return (left.containerPort !== undefined && left.containerPort === right.containerPort && left.protocol === right.protocol) ||
    (left.hostPort !== undefined && left.hostPort === right.hostPort)
}

function portRemovalSafe(current: InventoryPort, observed: InventoryPort): boolean {
  // Exact annotation equality: a manual description edit relinquishes ownership.
  return samePort(current, observed) && current.description === observed.description
}

function pathIdentityOwned(current: InventoryPath, observed: InventoryPath): boolean {
  return current.hostPath === observed.hostPath && current.containerPath === observed.containerPath && current.readOnly === observed.readOnly
}

function pathRemovalSafe(current: InventoryPath, observed: InventoryPath): boolean {
  // Exact annotation equality: a manual purpose edit relinquishes ownership.
  return pathIdentityOwned(current, observed) && current.purpose === observed.purpose
}

function reconcile(
  existing: InventoryService,
  candidate: PortainerServiceCandidate,
  previous: ObservedSnapshot | undefined,
  ownPrevious: ObservedSnapshot | undefined,
  allApplied: { ports: InventoryPort[]; paths: InventoryPath[]; dependencyIds: string[] },
  now: string,
  dependency: DependencyDiscovery,
  portsObservable: boolean,
): {
  service: Omit<InventoryService, 'revision'>
  changed: boolean
  manual: number
  conflicts: number
  secretMounts: number
  observedDependencyIds: string[]
  appliedFields: Partial<Record<'dockerImage' | 'network' | 'status', string>>
  appliedPorts: InventoryPort[]
  appliedPaths: InventoryPath[]
  appliedAt: string
} {
  const next = structuredClone(existing)
  let changed = false
  let manual = 0
  let conflicts = 0
  let secretMounts = 0
  const appliedFields: Partial<Record<'dockerImage' | 'network' | 'status', string>> = {}
  const ownPorts = ownPrevious?.ports ?? []
  const ownPaths = ownPrevious?.paths ?? []
  const appliedPorts: InventoryPort[] = []
  const appliedPaths: InventoryPath[] = []

  const scalar = (key: 'dockerImage' | 'network' | 'status') => {
    const observed = candidate[key]
    const target = next as unknown as Record<string, unknown>
    if (!observed) return
    if (target[key] === observed) {
      // Matching discovery never transfers a manual value. Keep ownership only
      // for a value this source itself applied.
      if (ownPrevious?.appliedFields?.[key] === observed) appliedFields[key] = observed
      return
    }
    if (!target[key]) { target[key] = observed; appliedFields[key] = observed; changed = true; return }
    // Updating a current value is safe only when it is the exact value the last
    // applying source wrote (not an arbitrary older observation).
    if (previous?.appliedFields?.[key] !== undefined && target[key] === previous.appliedFields[key]) {
      target[key] = observed
      appliedFields[key] = observed
      changed = true
      return
    }
    manual += 1
  }
  scalar('dockerImage')
  scalar('network')
  if (candidate.status !== 'retired') scalar('status')
  else if (ownPrevious?.appliedFields?.status === next.status) appliedFields.status = next.status

  // A stopped or host-networked container does not report a complete port list.
  // Only source-local fingerprints are retained; foreign rows are never claimed.
  if (portsObservable) {
    const knownPorts = allApplied.ports
    const knownPortsById = new Map(knownPorts.map((port) => [port.id, port]))
    const currentPortsById = new Map(next.ports.map((port) => [port.id, port]))
    const matchedKnownPorts = new Set<string>()
    const matchedCurrentPorts = new Set<string>()
    for (const observed of candidate.ports) {
      const exact = next.ports.find((port) => !matchedCurrentPorts.has(port.id) && samePort(port, observed))
      if (exact) {
        matchedCurrentPorts.add(exact.id)
        const own = ownPorts.find((port) => port.id === exact.id && samePort(port, exact))
        if (own) {
          matchedKnownPorts.add(exact.id)
          // Preserve the annotations as applied, so a later manual edit cannot
          // be laundered into the ownership fingerprint.
          appliedPorts.push(own)
        }
        continue
      }
      const old = knownPorts.find((port) => !matchedKnownPorts.has(port.id) && samePortIdentity(port, observed))
      if (old) {
        const current = currentPortsById.get(old.id)
        const own = ownPorts.find((port) => port.id === old.id && samePort(port, old))
        if (current && samePort(current, old) && own) {
          current.hostPort = observed.hostPort
          current.containerPort = observed.containerPort
          current.protocol = observed.protocol
          appliedPorts.push({
            ...own,
            hostPort: current.hostPort,
            containerPort: current.containerPort,
            protocol: current.protocol,
          })
          matchedKnownPorts.add(old.id)
          matchedCurrentPorts.add(current.id)
          changed = true
          continue
        }
        if (current) {
          manual += 1
          matchedKnownPorts.add(old.id)
          matchedCurrentPorts.add(current.id)
          continue
        }
      }
      const staleOwned = (port: InventoryPort) => {
        const known = knownPortsById.get(port.id)
        return Boolean(known && !matchedKnownPorts.has(known.id) && samePort(port, known))
      }
      const conflict = next.ports.some((port) => !staleOwned(port) && (
        (observed.hostPort !== undefined && port.hostPort === observed.hostPort) ||
        (port.containerPort === observed.containerPort && port.protocol === observed.protocol)))
      if (conflict) { conflicts += 1; continue }
      const added = { ...observed, id: randomUUID() }
      next.ports.push(added)
      appliedPorts.push(added)
      changed = true
    }
    for (const old of knownPorts) {
      if (matchedKnownPorts.has(old.id)) continue
      // Only the source that applied a row may remove it.
      const own = ownPorts.find((port) => port.id === old.id && samePort(port, old))
      if (!own) continue
      const current = currentPortsById.get(old.id)
      if (!current || !portRemovalSafe(current, own)) { if (current) manual += 1; continue }
      next.ports = next.ports.filter((port) => port.id !== old.id)
      changed = true
    }
  } else {
    appliedPorts.push(...ownPorts)
  }

  const knownPaths = allApplied.paths
  const currentPathsById = new Map(next.paths.map((item) => [item.id, item]))
  const matchedKnownPaths = new Set<string>()
  const matchedCurrentPaths = new Set<string>()
  for (const observed of candidate.paths) {
    if (isSensitiveHostPath(observed.hostPath)) { secretMounts += 1; continue }
    const exact = next.paths.find((item) => !matchedCurrentPaths.has(item.id) && item.hostPath === observed.hostPath && item.containerPath === observed.containerPath)
    if (exact) {
      matchedCurrentPaths.add(exact.id)
      const own = ownPaths.find((item) => item.id === exact.id && item.hostPath === exact.hostPath && item.containerPath === exact.containerPath)
      if (own) {
        matchedKnownPaths.add(exact.id)
        // Fingerprint keeps the originally applied annotations but records the
        // readOnly value actually written, or a later removal cannot reconcile.
        let appliedReadOnly = own.readOnly
        if (exact.readOnly !== observed.readOnly && own.readOnly === exact.readOnly) {
          exact.readOnly = observed.readOnly
          appliedReadOnly = observed.readOnly
          changed = true
        } else if (exact.readOnly !== observed.readOnly) manual += 1
        if (!exact.purpose && observed.purpose) { exact.purpose = observed.purpose; changed = true }
        appliedPaths.push({ ...own, readOnly: appliedReadOnly })
      }
      continue
    }
    const old = knownPaths.find((item) => !matchedKnownPaths.has(item.id) && item.containerPath === observed.containerPath)
    if (old) {
      const current = currentPathsById.get(old.id)
      const own = ownPaths.find((item) => item.id === old.id && item.hostPath === old.hostPath && item.containerPath === old.containerPath)
      if (current && pathIdentityOwned(current, old) && own) {
        current.hostPath = observed.hostPath
        current.readOnly = observed.readOnly
        if (!current.purpose && observed.purpose) current.purpose = observed.purpose
        appliedPaths.push({ ...own, hostPath: current.hostPath, readOnly: current.readOnly })
        matchedKnownPaths.add(old.id)
        matchedCurrentPaths.add(current.id)
        changed = true
        continue
      }
      if (current) {
        manual += 1
        matchedKnownPaths.add(old.id)
        matchedCurrentPaths.add(current.id)
        continue
      }
    }
    if (next.paths.some((item) => item.containerPath === observed.containerPath)) { conflicts += 1; continue }
    const addedPath = { ...observed, id: randomUUID() }
    next.paths.push(addedPath)
    appliedPaths.push(addedPath)
    changed = true
  }
  for (const old of knownPaths) {
    if (matchedKnownPaths.has(old.id)) continue
    const own = ownPaths.find((item) => item.id === old.id && item.hostPath === old.hostPath && item.containerPath === old.containerPath)
    if (!own) continue
    const current = currentPathsById.get(old.id)
    if (!current || !pathRemovalSafe(current, own)) { if (current) manual += 1; continue }
    next.paths = next.paths.filter((item) => item.id !== old.id)
    changed = true
  }

  // Exposure is a reachability claim owned by a human or a verified tunnel
  // source. Docker container metadata cannot prove it, so sync never writes it.

  // Dependencies are merged per source. Every source's applied edges are
  // evidence; only the applying source may clear its own edge.
  const ownDependencyIds = ownPrevious?.dependencyIds ?? []
  const allDependencyIds = allApplied.dependencyIds
  const manualDependencyIds = next.dependencyIds.filter((id) => !allDependencyIds.includes(id))
  const foreignDependencyIds = allDependencyIds.filter((id) => !ownDependencyIds.includes(id))
  const preservedDependencyIds = [...new Set([...manualDependencyIds, ...foreignDependencyIds])]
  const preexistingDependencyIds = next.dependencyIds
  const ownObserved = (dependency.state === 'explicit'
    // Claim only edges this source newly inserts or already owned. A
    // preexisting manual or foreign edge is never acquired by matching it.
    ? dependency.targetIds.filter((id) => ownDependencyIds.includes(id) || !preexistingDependencyIds.includes(id))
    : dependency.state === 'none'
      ? []
      // Unknown: this source keeps ownership only of its own edges still
      // present. Foreign evidence is preserved but not claimed.
      : ownDependencyIds.filter((id) => next.dependencyIds.includes(id))
  ).filter((id) => id !== next.id)
  const mergedDependencyIds = dependency.state === 'unknown'
    ? [...new Set([...preservedDependencyIds, ...allDependencyIds.filter((id) => next.dependencyIds.includes(id))])]
    : [...new Set([...preservedDependencyIds, ...ownObserved])]
  if (mergedDependencyIds.join('\0') !== next.dependencyIds.join('\0')) {
    next.dependencyIds = mergedDependencyIds
    changed = true
  }

  const appliedAt = changed ? now : ownPrevious?.appliedAt ?? now
  if (changed) next.updatedAt = now

  const { revision, ...service } = next
  void revision
  return {
    service,
    changed,
    manual,
    conflicts,
    secretMounts,
    observedDependencyIds: ownObserved,
    appliedFields,
    appliedPorts,
    appliedPaths,
    appliedAt,
  }
}

/**
 * Fingerprint of fields written from discovery. purpose and description are
 * retained only to avoid removing a user-edited child on a later sync; the
 * reconciliation logic never writes them from this snapshot.
 */
function observedSnapshot(
  service: { dockerImage: string; network: string; status: InventoryService['status'] },
  dependency: DependencyDiscovery,
  dependencyIds: string[],
  ports: InventoryPort[],
  paths: InventoryPath[],
  appliedFields: Partial<Record<'dockerImage' | 'network' | 'status', string>>,
  appliedAt: string,
): ObservedSnapshot {
  return {
    applied: true,
    appliedAt,
    appliedFields,
    dockerImage: service.dockerImage,
    network: service.network,
    status: service.status,
    dependencyState: dependency.state,
    dependencyIds,
    // Source-local fingerprints only. Foreign or manual rows are never
    // serialized as owned, and annotations are the ones originally applied.
    ports,
    paths,
  }
}

function classifyObservation(container: DockerContainer | undefined, lastSeenAt: string): Omit<PortainerSyncObservation, 'serviceId'> {
  if (!container) {
    return { source: 'sync', containerPresent: false, ports: 'unknown', mounts: 'unknown', network: 'unknown' }
  }
  const running = ['running', 'restarting'].includes(container.state.trim().toLowerCase())
  const bind = container.mounts.filter((mount) => mount.type === 'bind' && !isSensitiveHostPath(mount.source) && !DOCKER_SOCKET.test(mount.source)).length
  const named = container.mounts.filter((mount) => mount.type === 'volume').length
  const secret = container.mounts.filter((mount) => isSensitiveHostPath(mount.source) || DOCKER_SOCKET.test(mount.source)).length
  const other = container.mounts.length - bind - named - secret
  return {
    source: 'sync',
    containerPresent: true,
    // Docker reports no port mappings for a stopped container. That is missing
    // evidence, not proof that it has no ports.
    ports: !running ? 'unknown' : container.ports.length ? 'observed' : container.networks.includes('host') ? 'unknown' : 'none',
    mounts: bind ? 'bind' : named ? 'named-volume' : secret && !other ? 'secret-only' : container.mounts.length === 0 ? 'none' : 'unknown',
    network: container.networks.includes('host') ? 'host' : container.networks.length ? 'observed' : 'none',
    lastSeenAt,
  }
}

/**
 * Explicit Compose dependencies are the only automatically trusted source.
 * Absence of the label is unknown (older Compose versions omit it), malformed or
 * truncated labels are unknown, and an explicit empty label is the only
 * verified none. Targets must resolve through current container bindings, never
 * through a name guess.
 */
function resolveDependencies(
  compose: DockerComposeMetadata | undefined,
  targets: Map<string, string[]>,
  boundByContainerId: Map<string, string>,
): DependencyDiscovery {
  if (!compose) return { state: 'unknown', targetIds: [] }
  if (compose.dependsOnState === 'absent' || compose.dependsOnState === 'invalid') return { state: 'unknown', targetIds: [] }
  if (compose.dependsOnState === 'empty') return { state: 'none', targetIds: [] }
  const ids: string[] = []
  for (const name of compose.dependsOn) {
    const containerIds = targets.get(`${compose.project}\0${name}`) ?? []
    if (containerIds.length !== 1) return { state: 'unknown', targetIds: [] }
    const serviceId = boundByContainerId.get(containerIds[0])
    if (!serviceId) return { state: 'unknown', targetIds: [] }
    if (!ids.includes(serviceId)) ids.push(serviceId)
  }
  return { state: 'explicit', targetIds: ids }
}

function createService(candidate: PortainerServiceCandidate, hostId: string, now: string): NewInventoryService {
  const ports = candidate.ports.filter((port, index, all) => all.findIndex((item) => samePort(item, port)) === index)
  const paths = candidate.paths
    .filter((item) => !isSensitiveHostPath(item.hostPath))
    .filter((item, index, all) => all.findIndex((other) => other.hostPath === item.hostPath && other.containerPath === item.containerPath) === index)
    .map((item) => ({ ...item, id: randomUUID() }))
  return {
    id: randomUUID(),
    name: candidate.name,
    containerName: candidate.containerName,
    dockerImage: candidate.dockerImage,
    description: '',
    applicationUrl: '',
    status: candidate.status,
    hostId,
    internalUrl: '',
    ports: ports.map((port) => ({ ...port, id: randomUUID() })),
    paths,
    network: candidate.network,
    exposure: candidate.exposure,
    dependencyIds: [],
    notes: '',
    createdAt: now,
    updatedAt: now,
  }
}
