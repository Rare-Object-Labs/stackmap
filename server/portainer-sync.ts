import { randomUUID } from 'node:crypto'
import type { InventoryPath, InventoryPort, InventoryService, NewInventoryService } from './inventory.js'
import {
  isDockerCompatibleEnvironment,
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

export type PortainerSyncErrorCode =
  | 'PORTAINER_SYNC_BUSY'
  | 'PORTAINER_SYNC_FAILED'
  | 'PORTAINER_SYNC_STALE'
  | 'PORTAINER_SYNC_REQUEST_INVALID'

export class PortainerSyncError extends Error {
  constructor(public readonly code: PortainerSyncErrorCode, message: string) { super(message) }
}

export interface PortainerSyncStatus {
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

export interface PortainerSyncOptions {
  now?: () => number
  intervalMs?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
}

/**
 * Opt-in, read-only Portainer reconciliation. Discovery is completed for every
 * environment before a single transactional plan is applied; any failure leaves
 * inventory untouched. Services are never deleted or retired, and fields that a
 * user has changed since the last observed value are preserved.
 */
export class PortainerSyncService {
  private readonly now: () => number
  private readonly intervalMs: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private timer?: ReturnType<typeof setTimeout>
  private running = false
  private state: PortainerSyncState

  constructor(
    private readonly client: PreviewClient,
    private readonly token: string,
    private readonly repository: SqliteInventoryRepository,
    private readonly origin: string,
    options: PortainerSyncOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BACKOFF_MS
    this.maxBackoffMs = options.maxBackoffMs ?? MAX_BACKOFF_MS
    this.state = this.repository.portainerSyncState(this.origin) ?? {
      lastError: '',
      consecutiveFailures: 0,
      summary: {},
    }
  }

  status(): PortainerSyncStatus {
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

  async syncNow(): Promise<PortainerSyncStatus> {
    if (this.running) throw new PortainerSyncError('PORTAINER_SYNC_BUSY', 'A Portainer sync is already running.')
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
      const message = error instanceof Error ? error.message : 'Portainer synchronization failed.'
      this.repository.recordPortainerSyncFailure(this.origin, {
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
      throw error instanceof PortainerSyncError
        ? error
        : new PortainerSyncError('PORTAINER_SYNC_FAILED', message)
    } finally {
      this.running = false
      this.schedule(this.delayUntilNextAttempt())
    }
  }

  private async buildPlan(attemptedAt: string): Promise<PortainerSyncPlan> {
    const inventory = this.repository.inventorySnapshot()
    const bindings = this.repository.portainerBindings(this.origin)
    const records = this.repository.portainerSyncRecords(this.origin)
    const environments = (await this.client.environments(this.token)).filter(isDockerCompatibleEnvironment)

    const discovered: Array<{ environment: PortainerEndpoint; containers: DockerContainer[]; mapped: ReturnType<typeof mapEnvironment> }> = []
    for (const environment of environments) {
      const [info, version, containers] = await Promise.all([
        this.client.info(environment.id, this.token),
        this.client.version(environment.id, this.token),
        this.client.containers(environment.id, this.token),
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
      for (const candidate of mapped.services) {
        const identity = normalizeIdentity(candidate.containerName, candidate.containerId)
        seen.add(`${environment.id}\0${identity}`)
        const raw = containersById.get(candidate.containerId)
        const record = records.find((item) => item.environmentId === environment.id && item.identity === identity)
        const binding = bindings.containers.find((item) => item.environmentId === environment.id && item.containerId === candidate.containerId)
        let existing = record?.serviceId
          ? inventory.services.find((item) => item.id === record.serviceId)
          : binding?.serviceId
            ? inventory.services.find((item) => item.id === binding.serviceId)
            : undefined
        if (!existing) {
          const nameMatches = inventory.services.filter((item) => item.containerName.trim().toLowerCase() === identity)
          const onHost = nameMatches.filter((item) => item.hostId === hostId)
          if (onHost.length === 1) existing = onHost[0]
          else if (nameMatches.length > 0) { summary.conflicts += 1; continue }
        }

        let serviceId: string
        const dependency = resolveDependencies(raw?.compose, composeTargets, boundByContainerId)
        const portsObservable = raw !== undefined && ['running', 'restarting'].includes(raw.state.trim().toLowerCase()) && !raw.networks.includes('host')
        if (existing) {
          const previous = record ? parseObserved(record.observed) : undefined
          const reconciled = reconcile(existing, candidate, previous, now, dependency, portsObservable)
          const observed = JSON.stringify(observedSnapshot(reconciled.service, candidate, dependency, reconciled.observedDependencyIds, portsObservable, previous?.ports))
          services.push({
            environmentId: environment.id,
            identity,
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
            observed: JSON.stringify(observedSnapshot(created, candidate, dependency, created.dependencyIds, portsObservable, undefined)),
          })
          summary.createdServices += 1
          summary.secretMountsSkipped += candidate.paths.filter((item) => isSensitiveHostPath(item.hostPath)).length
          serviceId = created.id
        }
        boundByContainerId.set(candidate.containerId, serviceId)
        if (dependency.state === 'explicit') summary.dependencyLinks += dependency.targetIds.filter((id) => id !== serviceId).length
        else if (dependency.state === 'none') summary.dependencyNone += 1
        else summary.dependencyUnknown += 1
        matchedServiceIds.add(serviceId)
        observations.push({ serviceId, ...classifyObservation(raw, attemptedAt) })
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

    for (const service of inventory.services) {
      if (matchedServiceIds.has(service.id)) continue
      const record = records.find((item) => item.serviceId === service.id)
      const legacy = bindings.containers.some((item) => item.serviceId === service.id)
      observations.push({
        serviceId: service.id,
        source: record ? 'sync' : legacy ? 'legacy' : 'manual',
        containerPresent: false,
        ports: 'unknown',
        mounts: 'unknown',
        network: 'unknown',
        ...(record?.lastSeenAt ? { lastSeenAt: record.lastSeenAt } : {}),
      })
    }

    return {
      origin: this.origin,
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
    if (byAddress.length === 1) {
      hosts.push({ environmentId, hostId: byAddress[0].id })
      return byAddress[0].id
    }
    if (byAddress.length > 1) {
      summary.hostConflicts += 1
      return undefined
    }
    const nameMatches = inventory.hosts.filter((item) => item.name.trim().toLowerCase() === candidate.name.trim().toLowerCase())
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
  return samePort(current, observed) && (!current.description || current.description === observed.description)
}

function pathIdentityOwned(current: InventoryPath, observed: InventoryPath): boolean {
  return current.hostPath === observed.hostPath && current.containerPath === observed.containerPath && current.readOnly === observed.readOnly
}

function pathRemovalSafe(current: InventoryPath, observed: InventoryPath): boolean {
  return pathIdentityOwned(current, observed) && (!current.purpose || current.purpose === observed.purpose)
}

function reconcile(
  existing: InventoryService,
  candidate: PortainerServiceCandidate,
  previous: ObservedSnapshot | undefined,
  now: string,
  dependency: DependencyDiscovery,
  portsObservable: boolean,
): { service: Omit<InventoryService, 'revision'>; changed: boolean; manual: number; conflicts: number; secretMounts: number; observedDependencyIds: string[] } {
  const next = structuredClone(existing)
  let changed = false
  let manual = 0
  let conflicts = 0
  let secretMounts = 0

  const scalar = (key: 'dockerImage' | 'network' | 'status') => {
    const observed = candidate[key]
    const target = next as unknown as Record<string, unknown>
    const prior = previous as unknown as Record<string, unknown> | undefined
    if (!observed || target[key] === observed) return
    if (!target[key]) { target[key] = observed; changed = true; return }
    if (prior && target[key] === prior[key]) { target[key] = observed; changed = true; return }
    manual += 1
  }
  scalar('dockerImage')
  scalar('network')
  if (candidate.status !== 'retired') scalar('status')

  // A stopped or host-networked container does not report a complete port list.
  // Keep the last known owned rows and their fingerprint; absence is not removal.
  if (portsObservable) {
    const oldPorts = previous?.ports ?? []
    const oldPortsById = new Map(oldPorts.map((port) => [port.id, port]))
    const currentPortsById = new Map(next.ports.map((port) => [port.id, port]))
    const matchedOldPorts = new Set<string>()
    const matchedCurrentPorts = new Set<string>()
    for (const observed of candidate.ports) {
      const exact = next.ports.find((port) => !matchedCurrentPorts.has(port.id) && samePort(port, observed))
      if (exact) {
        matchedCurrentPorts.add(exact.id)
        if (oldPortsById.has(exact.id)) matchedOldPorts.add(exact.id)
        continue
      }
      const old = oldPorts.find((port) => !matchedOldPorts.has(port.id) && samePortIdentity(port, observed))
      if (old) {
        const current = currentPortsById.get(old.id)
        if (current && samePort(current, old)) {
          current.hostPort = observed.hostPort
          current.containerPort = observed.containerPort
          current.protocol = observed.protocol
          matchedOldPorts.add(old.id)
          matchedCurrentPorts.add(current.id)
          changed = true
          continue
        }
        if (current) {
          manual += 1
          matchedOldPorts.add(old.id)
          matchedCurrentPorts.add(current.id)
          continue
        }
      }
      const staleOwned = (port: InventoryPort) => {
        const oldPort = oldPortsById.get(port.id)
        return Boolean(oldPort && !matchedOldPorts.has(oldPort.id) && samePort(port, oldPort))
      }
      const conflict = next.ports.some((port) => !staleOwned(port) && (
        (observed.hostPort !== undefined && port.hostPort === observed.hostPort) ||
        (port.containerPort === observed.containerPort && port.protocol === observed.protocol)))
      if (conflict) { conflicts += 1; continue }
      next.ports.push({ ...observed, id: randomUUID() })
      changed = true
    }
    for (const old of oldPorts) {
      if (matchedOldPorts.has(old.id)) continue
      const current = currentPortsById.get(old.id)
      if (!current || !portRemovalSafe(current, old)) { if (current) manual += 1; continue }
      next.ports = next.ports.filter((port) => port.id !== old.id)
      changed = true
    }

  }

  const oldPaths = previous?.paths ?? []
  const oldPathsById = new Map(oldPaths.map((item) => [item.id, item]))
  const currentPathsById = new Map(next.paths.map((item) => [item.id, item]))
  const matchedOldPaths = new Set<string>()
  const matchedCurrentPaths = new Set<string>()
  for (const observed of candidate.paths) {
    if (isSensitiveHostPath(observed.hostPath)) { secretMounts += 1; continue }
    const exact = next.paths.find((item) => !matchedCurrentPaths.has(item.id) && item.hostPath === observed.hostPath && item.containerPath === observed.containerPath)
    if (exact) {
      matchedCurrentPaths.add(exact.id)
      const old = oldPathsById.get(exact.id)
      if (old) {
        matchedOldPaths.add(old.id)
        if (pathIdentityOwned(exact, old) && exact.readOnly !== observed.readOnly) { exact.readOnly = observed.readOnly; changed = true }
        else if (exact.readOnly !== observed.readOnly) manual += 1
      }
      if (!exact.purpose && observed.purpose) { exact.purpose = observed.purpose; changed = true }
      continue
    }
    const old = oldPaths.find((item) => !matchedOldPaths.has(item.id) && item.containerPath === observed.containerPath)
    if (old) {
      const current = currentPathsById.get(old.id)
      if (current && pathIdentityOwned(current, old)) {
        current.hostPath = observed.hostPath
        current.readOnly = observed.readOnly
        if (!current.purpose && observed.purpose) current.purpose = observed.purpose
        matchedOldPaths.add(old.id)
        matchedCurrentPaths.add(current.id)
        changed = true
        continue
      }
      if (current) {
        manual += 1
        matchedOldPaths.add(old.id)
        matchedCurrentPaths.add(current.id)
        continue
      }
    }
    if (next.paths.some((item) => item.containerPath === observed.containerPath)) { conflicts += 1; continue }
    next.paths.push({ ...observed, id: randomUUID() })
    changed = true
  }
  for (const old of oldPaths) {
    if (matchedOldPaths.has(old.id)) continue
    const current = currentPathsById.get(old.id)
    if (!current || !pathRemovalSafe(current, old)) { if (current) manual += 1; continue }
    next.paths = next.paths.filter((item) => item.id !== old.id)
    changed = true
  }

  // Exposure is a reachability claim owned by a human or a verified tunnel
  // source. Docker container metadata cannot prove it, so sync never writes it.

  // Dependencies are merged, never replaced wholesale: edges not written by a
  // previous sync are treated as manual and preserved. "unknown" keeps the last
  // observed set; "none" is only asserted from verified compose metadata.
  const previousDependencyIds = previous?.dependencyIds ?? []
  const manualDependencyIds = next.dependencyIds.filter((id) => !previousDependencyIds.includes(id))
  const observedDependencyIds = (dependency.state === 'explicit'
    ? dependency.targetIds
    : dependency.state === 'none'
      ? []
      // Unknown: keep ownership only for edges still present. A previously
      // observed edge the user removed is not resurrected.
      : previousDependencyIds.filter((id) => next.dependencyIds.includes(id))
  ).filter((id) => id !== next.id && !manualDependencyIds.includes(id))
  const mergedDependencyIds = [...manualDependencyIds, ...observedDependencyIds]
  if (mergedDependencyIds.join('\0') !== next.dependencyIds.join('\0')) {
    next.dependencyIds = mergedDependencyIds
    changed = true
  }

  if (changed) next.updatedAt = now

  const { revision, ...service } = next
  void revision
  return { service, changed, manual, conflicts, secretMounts, observedDependencyIds }
}

/**
 * Fingerprint of fields written from discovery. purpose and description are
 * retained only to avoid removing a user-edited child on a later sync; the
 * reconciliation logic never writes them from this snapshot.
 */
function observedSnapshot(
  service: { ports: InventoryPort[]; paths: InventoryPath[] },
  candidate: PortainerServiceCandidate,
  dependency: DependencyDiscovery,
  dependencyIds: string[],
  portsObservable: boolean,
  retainedPorts: InventoryPort[] | undefined,
): ObservedSnapshot {
  return {
    dockerImage: candidate.dockerImage,
    network: candidate.network,
    status: candidate.status,
    dependencyState: dependency.state,
    dependencyIds,
    // When ports cannot be observed (stopped or host networking), keep the last
    // known fingerprint instead of recording an empty one as if it were verified.
    ports: portsObservable
      ? service.ports.filter((port) => candidate.ports.some((observed) => samePort(port, observed)))
      : retainedPorts ?? [],
    paths: service.paths.filter((item) => !isSensitiveHostPath(item.hostPath) && candidate.paths.some((observed) => observed.hostPath === item.hostPath && observed.containerPath === item.containerPath)),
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
