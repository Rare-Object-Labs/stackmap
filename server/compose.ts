import { randomBytes, randomUUID } from 'node:crypto'
import { parseDocument } from 'yaml'
import type { InventoryHost, InventoryPath, InventoryPort, InventoryService } from './inventory.js'
import { inferBindMountPurpose } from './portainer.js'
import { portProtocolsOverlap } from './portainer-conflicts.js'
import {
  ComposeImportConflictError,
  InventoryValidationError,
  type InventorySnapshot,
  type SqliteInventoryRepository,
} from './repository.js'

const PREVIEW_TTL_MS = 5 * 60 * 1000
const MAX_YAML_BYTES = 512 * 1024
const MAX_SERVICES = 200
const MAX_ALIASES = 100
const CAPACITY = 8
const MAX_TEXT_LENGTH = 4096
const MAX_WARNING_SNIPPET = 120
const MAX_PROJECTED_BYTES = 8 * 1024 * 1024
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/

export interface ComposeWarning { code: string; message: string }
export interface ComposeConflict { code: string; message: string; blocking: boolean }

export interface ComposeServiceCandidate extends Omit<InventoryService, 'revision'> {
  sourceService: string
  networkOptions: string[]
  warnings: ComposeWarning[]
  conflicts: ComposeConflict[]
  alreadyExists: boolean
}

export interface ComposePreview {
  previewToken: string
  expectedInventoryRevision: number
  services: ComposeServiceCandidate[]
  existingHosts: Array<Pick<InventoryHost, 'id' | 'name' | 'ipAddress'>>
}

interface StoredPreview {
  expiresAt: number
  preview: ComposePreview
}

export class ComposeError extends Error {
  constructor(public readonly code: string, message: string) { super(message) }
}

/**
 * Parses Compose YAML without executing or interpolating it. Only an explicit
 * allowlist of fields is read; environment, env_file, secrets, configs, labels,
 * and commands are ignored so credentials and secrets are never collected.
 */
export function parseComposeInventory(text: string): ComposeServiceCandidate[] {
  if (typeof text !== 'string' || !text.trim()) throw new ComposeError('COMPOSE_YAML_REQUIRED', 'Paste or upload a Compose YAML file.')
  if (Buffer.byteLength(text, 'utf8') > MAX_YAML_BYTES) throw new ComposeError('COMPOSE_YAML_TOO_LARGE', 'The Compose YAML must be 512 KiB or smaller.')
  const document = parseDocument(text, { schema: 'core', uniqueKeys: true, strict: true })
  if (document.errors.length) throw new ComposeError('COMPOSE_YAML_INVALID', 'The Compose YAML is not valid.')
  if (document.warnings.some((warning) => /tag|alias|duplicate/i.test(warning.message))) {
    throw new ComposeError('COMPOSE_YAML_INVALID', 'The Compose YAML uses an unsupported feature.')
  }
  let rootValue: unknown
  try {
    rootValue = document.toJS({ maxAliasCount: MAX_ALIASES })
  } catch {
    throw new ComposeError('COMPOSE_YAML_INVALID', 'The Compose YAML could not be parsed safely.')
  }
  const root = record(rootValue)
  if (!root) throw new ComposeError('COMPOSE_YAML_INVALID', 'The Compose YAML must contain a services mapping.')
  const servicesValue = root.services
  if (servicesValue === undefined) throw new ComposeError('COMPOSE_YAML_INVALID', 'The Compose YAML must contain a services mapping.')
  const services = record(servicesValue)
  if (!services) throw new ComposeError('COMPOSE_YAML_INVALID', 'The Compose services field must be a mapping.')
  const names = Object.keys(services)
  if (!names.length) throw new ComposeError('COMPOSE_YAML_EMPTY', 'The Compose YAML does not define any services.')
  if (names.length > MAX_SERVICES) throw new ComposeError('COMPOSE_YAML_TOO_LARGE', `The Compose YAML defines more than ${MAX_SERVICES} services.`)
  const timestamp = new Date().toISOString()
  const budget: ProjectionBudget = { remaining: MAX_PROJECTED_BYTES }
  return names.map((name) => {
    const candidate = mapComposeService(name, services[name], timestamp)
    chargeProjection(budget, candidate)
    return candidate
  })
}

export class ComposePreviewService {
  private readonly previews = new Map<string, StoredPreview>()

  constructor(
    private readonly snapshot: () => InventorySnapshot,
    private readonly repository: SqliteInventoryRepository,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = PREVIEW_TTL_MS,
  ) {}

  preview(yaml: string, hostId?: string): ComposePreview {
    this.cleanup()
    if (this.previews.size >= CAPACITY) {
      throw new ComposeError('COMPOSE_CAPACITY', 'Too many Compose previews are active. Retry after an existing preview expires or is cancelled.')
    }
    const inventory = this.snapshot()
    if (hostId !== undefined && hostId !== '' && !inventory.hosts.some(({ id }) => id === hostId)) {
      throw new ComposeError('COMPOSE_SELECTION_INVALID', 'The selected target host does not exist.')
    }
    const services = parseComposeInventory(yaml).map((service) => ({
      ...service,
      hostId: hostId ?? '',
    }))
    for (const service of services) addInventoryConflicts(service, inventory)
    addDiscoveryConflicts(services)
    const previewToken = opaqueToken()
    const preview: ComposePreview = {
      previewToken,
      expectedInventoryRevision: inventory.revision,
      services,
      existingHosts: inventory.hosts.map(({ id, name, ipAddress }) => ({ id, name, ipAddress })),
    }
    this.previews.set(previewToken, { expiresAt: this.now() + this.ttlMs, preview: structuredClone(preview) })
    return preview
  }

  confirm(previewToken: string, expectedRevision: number, selected: unknown) {
    this.cleanup()
    const stored = this.previews.get(previewToken)
    if (!stored || stored.preview.expectedInventoryRevision !== expectedRevision) {
      throw new ComposeError('COMPOSE_PREVIEW_INVALID', 'The Compose preview is invalid or expired. Parse the YAML again.')
    }
    const services = validateConfirmationSelection(selected, stored.preview)
    try {
      const result = this.repository.importCompose({
        expectedRevision,
        services: services.map((candidate) => ({
          id: candidate.id,
          name: candidate.name,
          containerName: candidate.containerName,
          dockerImage: candidate.dockerImage,
          description: candidate.description,
          applicationUrl: candidate.applicationUrl,
          status: candidate.status,
          ...(candidate.hostId ? { hostId: candidate.hostId } : {}),
          internalUrl: candidate.internalUrl,
          ports: candidate.ports,
          paths: candidate.paths,
          network: candidate.network,
          exposure: candidate.exposure,
          dependencyIds: candidate.dependencyIds,
          notes: candidate.notes,
          createdAt: candidate.createdAt,
          updatedAt: candidate.updatedAt,
        })),
      })
      this.previews.delete(previewToken)
      return result
    } catch (error) {
      if (error instanceof ComposeImportConflictError) {
        this.previews.delete(previewToken)
        throw new ComposeError(
          error.code,
          error.code === 'COMPOSE_PREVIEW_STALE'
            ? 'The inventory changed after preview. Parse the YAML again.'
            : 'A selected container name already exists. Parse the YAML again and choose different names.',
        )
      }
      if (error instanceof InventoryValidationError) throw new ComposeError('COMPOSE_CONFIRMATION_INVALID', error.message)
      throw error
    }
  }

  cancelPreview(token: string) {
    this.previews.delete(token)
  }

  clear() {
    this.previews.clear()
  }

  private cleanup() {
    const now = this.now()
    for (const [token, preview] of this.previews) if (preview.expiresAt <= now) this.previews.delete(token)
  }
}

function mapComposeService(sourceService: string, value: unknown, timestamp: string): ComposeServiceCandidate {
  if (!IDENTIFIER.test(sourceService)) throw new ComposeError('COMPOSE_YAML_INVALID', 'A Compose service name is invalid.')
  const definition = record(value)
  if (!definition) throw new ComposeError('COMPOSE_YAML_INVALID', `Compose service ${sourceService} must be a mapping.`)
  const warnings: ComposeWarning[] = []
  const conflicts: ComposeConflict[] = []
  const ignored = ['environment', 'env_file', 'secrets', 'configs', 'labels', 'command', 'entrypoint']
    .filter((key) => definition[key] !== undefined)
  if (ignored.length) {
    warnings.push({
      code: 'SECRETS_IGNORED',
      message: `Ignored ${ignored.join(', ')}. StackMap never collects environment values, secrets, or commands.`,
    })
  }

  const rawImage = typeof definition.image === 'string' ? definition.image.trim() : ''
  const image = rawImage ? boundedText(rawImage) : ''
  const build = definition.build !== undefined
  if (!image) {
    if (build) warnings.push({ code: 'BUILD_ONLY', message: 'This service builds from a local context; no image is recorded.' })
    else conflicts.push({ code: 'IMAGE_MISSING', message: 'Compose does not define an image for this service.', blocking: true })
  }
  const containerName = typeof definition.container_name === 'string' && definition.container_name.trim()
    ? boundedText(definition.container_name.trim())
    : sourceService
  if (containerName.length > 255) conflicts.push({ code: 'CONTAINER_NAME_INVALID', message: 'The container name is too long.', blocking: true })

  const ports = parsePorts(definition.ports, warnings)
  const parsedPaths = parseVolumes(definition.volumes, warnings)
  const networkOptions = parseNetworks(definition.networks)
  if (networkOptions.length > 1) {
    conflicts.push({ code: 'NETWORK_SELECTION_REQUIRED', message: 'Select one Compose network before import.', blocking: true })
  }

  return {
    id: randomUUID(),
    sourceService,
    name: sourceService,
    containerName,
    dockerImage: image,
    description: '',
    applicationUrl: '',
    status: 'planned',
    hostId: '',
    internalUrl: '',
    ports: ports.ports,
    paths: parsedPaths,
    network: networkOptions.length === 1 ? networkOptions[0] : '',
    exposure: ports.exposure,
    dependencyIds: [],
    notes: '',
    createdAt: timestamp,
    updatedAt: timestamp,
    warnings,
    conflicts,
    networkOptions,
    alreadyExists: false,
  }
}

function parsePorts(value: unknown, warnings: ComposeWarning[]): { ports: InventoryPort[]; exposure: InventoryService['exposure'] } {
  if (value === undefined) return { ports: [], exposure: 'local' }
  if (!Array.isArray(value)) throw new ComposeError('COMPOSE_YAML_INVALID', 'A Compose ports field must be a list.')
  const ports: InventoryPort[] = []
  let published = 0
  let nonLoopback = false
  for (const entry of value) {
    const parsed = parsePort(entry, warnings)
    if (!parsed) continue
    if (parsed.hostPort !== undefined) {
      published += 1
      if (!isLoopbackAddress(parsed.hostIp)) nonLoopback = true
    }
    ports.push({ id: randomUUID(), ...(parsed.hostPort === undefined ? {} : { hostPort: parsed.hostPort }), containerPort: parsed.containerPort, protocol: parsed.protocol, description: '' })
  }
  return { ports, exposure: published === 0 || !nonLoopback ? 'local' : 'unknown' }
}

function parsePort(value: unknown, warnings: ComposeWarning[]): { hostPort?: number; containerPort: number; protocol: InventoryPort['protocol']; hostIp: string } | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (/[{}]|\$\{/.test(trimmed)) { warnings.push({ code: 'PORT_INTERPOLATION_SKIPPED', message: `Skipped unresolved port value ${snippet(trimmed)}.` }); return undefined }
    const protocolSuffix = /\/(tcp|udp|sctp)$/i.exec(trimmed)
    const protocol = protocolSuffix ? normalizeProtocol(protocolSuffix[1], warnings) : 'tcp'
    const body = protocolSuffix ? trimmed.slice(0, protocolSuffix.index) : trimmed
    const ipv6 = /^\[([^\]]+)\]:(.+)$/.exec(body)
    const parts = ipv6 ? ['', ...ipv6[2].split(':')] : body.split(':')
    const hostIp = ipv6 ? ipv6[1] : parts.length === 3 ? parts[0] : ''
    const hostPart = parts.length === 3 ? parts[1] : parts.length === 2 ? parts[0] : undefined
    const containerPart = parts.length === 3 ? parts[2] : parts.length === 2 ? parts[1] : parts[0]
    if (parts.length > 3) { warnings.push({ code: 'PORT_SKIPPED', message: `Skipped unsupported port mapping ${snippet(trimmed)}.` }); return undefined }
    const containerPort = parsePortNumber(containerPart)
    if (containerPort === undefined) { warnings.push({ code: 'PORT_SKIPPED', message: `Skipped port mapping ${snippet(trimmed)} without a valid container port.` }); return undefined }
    if (hostPart !== undefined && /-/.test(hostPart)) { warnings.push({ code: 'PORT_RANGE_SKIPPED', message: `Skipped port range ${snippet(trimmed)}.` }); return undefined }
    const hostPort = hostPart === undefined ? undefined : parsePortNumber(hostPart)
    if (hostPart !== undefined && hostPort === undefined) { warnings.push({ code: 'PORT_SKIPPED', message: `Skipped port mapping ${snippet(trimmed)} with an invalid host port.` }); return undefined }
    return { ...(hostPort === undefined ? {} : { hostPort }), containerPort, protocol, hostIp }
  }
  const mapping = record(value)
  if (!mapping || Array.isArray(value)) { warnings.push({ code: 'PORT_SKIPPED', message: 'Skipped a ports entry that is not a string or mapping.' }); return undefined }
  const containerPort = parsePortNumber(mapping.target)
  if (containerPort === undefined) { warnings.push({ code: 'PORT_SKIPPED', message: 'Skipped a ports entry without a valid target.' }); return undefined }
  const published = mapping.published === undefined || mapping.published === null || mapping.published === '' ? undefined : parsePortNumber(mapping.published)
  if (mapping.published !== undefined && mapping.published !== null && mapping.published !== '' && published === undefined) {
    warnings.push({ code: 'PORT_SKIPPED', message: 'Skipped a ports entry with an invalid published port.' })
    return undefined
  }
  return {
    ...(published === undefined || published === 0 ? {} : { hostPort: published }),
    containerPort,
    protocol: normalizeProtocol(mapping.protocol, warnings),
    hostIp: typeof mapping.host_ip === 'string' ? mapping.host_ip : '',
  }
}

function parsePortNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 1 && value <= 65_535 ? value : undefined
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined
  const parsed = Number(value)
  return parsed >= 1 && parsed <= 65_535 ? parsed : undefined
}

function normalizeProtocol(value: unknown, warnings: ComposeWarning[]): InventoryPort['protocol'] {
  if (value === undefined || value === null || value === '') return 'tcp'
  const normalized = typeof value === 'string' ? value.toLowerCase() : ''
  if (normalized === 'tcp' || normalized === 'udp') return normalized
  warnings.push({ code: 'PROTOCOL_UNSUPPORTED', message: `Mapped unsupported protocol ${snippet(String(value))} to unknown.` })
  return 'unknown'
}

function parseVolumes(value: unknown, warnings: ComposeWarning[]): InventoryPath[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new ComposeError('COMPOSE_YAML_INVALID', 'A Compose volumes field must be a list.')
  const paths: InventoryPath[] = []
  for (const entry of value) {
    const parsed = parseVolume(entry, warnings)
    if (parsed) paths.push({ id: randomUUID(), hostPath: parsed.hostPath, containerPath: parsed.containerPath, purpose: inferBindMountPurpose(parsed.containerPath), readOnly: parsed.readOnly })
  }
  return paths
}

function parseVolume(value: unknown, warnings: ComposeWarning[]): { hostPath: string; containerPath: string; readOnly: boolean } | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || /\$\{/.test(trimmed)) { warnings.push({ code: 'VOLUME_SKIPPED', message: `Skipped unresolved volume value ${snippet(trimmed) || '(blank)'}.` }); return undefined }
    const parts = trimmed.split(':')
    if (parts.length >= 3 && /^[a-zA-Z]$/.test(parts[0])) parts.splice(0, 2, `${parts[0]}:${parts[1]}`)
    if (parts.length < 2) { warnings.push({ code: 'VOLUME_SKIPPED', message: `Skipped anonymous volume ${snippet(trimmed)}.` }); return undefined }
    if (parts.length > 3) { warnings.push({ code: 'VOLUME_SKIPPED', message: `Skipped unsupported volume mapping ${snippet(trimmed)}.` }); return undefined }
    return mapVolume(parts[0], parts[1], parts[2]?.split(',').includes('ro') ?? false, warnings)
  }
  const mapping = record(value)
  if (!mapping || Array.isArray(value)) { warnings.push({ code: 'VOLUME_SKIPPED', message: 'Skipped a volumes entry that is not a string or mapping.' }); return undefined }
  const type = typeof mapping.type === 'string' ? mapping.type : 'volume'
  if (type !== 'bind') { warnings.push({ code: 'VOLUME_SKIPPED', message: `Skipped ${snippet(type) || 'unknown'} volume at ${typeof mapping.target === 'string' ? snippet(mapping.target) : 'unknown destination'}.` }); return undefined }
  return mapVolume(mapping.source, mapping.target, mapping.read_only === true, warnings)
}

function mapVolume(source: unknown, containerPath: unknown, readOnly: boolean, warnings: ComposeWarning[]): { hostPath: string; containerPath: string; readOnly: boolean } | undefined {
  if (typeof source !== 'string' || !source.trim() || typeof containerPath !== 'string' || !containerPath.startsWith('/')) {
    warnings.push({ code: 'VOLUME_SKIPPED', message: 'Skipped a bind mount without a source and absolute container path.' })
    return undefined
  }
  const hostPath = boundedText(source.trim())
  const normalizedContainerPath = boundedText(containerPath)
  if (!isBindSource(hostPath)) {
    warnings.push({ code: 'VOLUME_SKIPPED', message: `Skipped named volume ${snippet(hostPath)}; only bind mounts are imported.` })
    return undefined
  }
  return { hostPath, containerPath: normalizedContainerPath, readOnly }
}

function isBindSource(source: string): boolean {
  return source.startsWith('/') || source.startsWith('.') || source.startsWith('~') || /^[a-zA-Z]:[\\/]/.test(source)
}

function parseNetworks(value: unknown): string[] {
  if (value === undefined) return []
  if (Array.isArray(value)) {
    return [...new Set(value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map((item) => boundedText(item.trim())))].sort()
  }
  const mapping = record(value)
  if (!mapping) throw new ComposeError('COMPOSE_YAML_INVALID', 'A Compose networks field must be a list or mapping.')
  return Object.keys(mapping).map(boundedText).sort()
}

function addInventoryConflicts(service: ComposeServiceCandidate, inventory: InventorySnapshot) {
  const hostId = service.hostId ?? ''
  const duplicateNames = inventory.services.filter((existing) =>
    (!hostId || existing.hostId === hostId) && existing.containerName.trim().toLowerCase() === service.containerName.trim().toLowerCase())
  if (duplicateNames.length) {
    service.alreadyExists = true
    service.conflicts.push({ code: 'CONTAINER_NAME_DUPLICATE', message: `Container name matches ${duplicateNames.map(({ name }) => name).join(', ')}.`, blocking: true })
  }
  for (const port of service.ports) {
    if (port.hostPort === undefined) continue
    for (const existing of inventory.services) {
      if (hostId && existing.hostId !== hostId) continue
      for (const existingPort of existing.ports) {
        if (port.hostPort === existingPort.hostPort && portProtocolsOverlap(port.protocol, existingPort.protocol)) {
          service.conflicts.push({ code: 'HOST_PORT_CONFLICT', message: `${port.hostPort}/${port.protocol} overlaps ${existing.name}.`, blocking: false })
        }
      }
    }
  }
}

function addDiscoveryConflicts(services: ComposeServiceCandidate[]) {
  services.forEach((service, index) => {
    for (const other of services.slice(index + 1)) {
      if (service.containerName.trim().toLowerCase() === other.containerName.trim().toLowerCase()) {
        service.conflicts.push({ code: 'DISCOVERED_CONTAINER_NAME_DUPLICATE', message: `Also defined as ${other.sourceService}.`, blocking: true })
        other.conflicts.push({ code: 'DISCOVERED_CONTAINER_NAME_DUPLICATE', message: `Also defined as ${service.sourceService}.`, blocking: true })
      }
    }
  })
}

function validateConfirmationSelection(value: unknown, preview: ComposePreview): ComposeServiceCandidate[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SERVICES) {
    throw new ComposeError('COMPOSE_CONFIRMATION_INVALID', 'Select at least one service to import.')
  }
  const originals = new Map(preview.services.map((service) => [service.id, service]))
  const existingHostIds = new Set(preview.existingHosts.map(({ id }) => id))
  const selectedIds = new Set<string>()
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw confirmationInvalid()
    const candidate = item as ComposeServiceCandidate
    const original = typeof candidate.id === 'string' ? originals.get(candidate.id) : undefined
    if (!original || selectedIds.has(candidate.id)) throw confirmationInvalid()
    if (Object.keys(candidate).sort().join('\0') !== Object.keys(original).sort().join('\0')) throw confirmationInvalid()
    selectedIds.add(candidate.id)
    const immutableKeys: Array<keyof ComposeServiceCandidate> = [
      'sourceService', 'id', 'name', 'containerName', 'dockerImage', 'description', 'applicationUrl',
      'internalUrl', 'exposure', 'dependencyIds', 'notes', 'createdAt', 'updatedAt', 'warnings',
      'networkOptions', 'alreadyExists',
    ]
    if (immutableKeys.some((key) => JSON.stringify(candidate[key]) !== JSON.stringify(original[key]))) throw confirmationInvalid()
    if (!['active', 'planned', 'paused', 'retired'].includes(candidate.status)) throw confirmationInvalid()
    if (candidate.hostId && !existingHostIds.has(candidate.hostId)) throw confirmationInvalid()
    if (candidate.networkOptions.length > 1 && !candidate.network) {
      throw new ComposeError('COMPOSE_CONFIRMATION_INVALID', 'Select one network for every selected service.')
    }
    if (candidate.network && !candidate.networkOptions.includes(candidate.network)) throw confirmationInvalid()
    if (!isExactSubset(candidate.ports, original.ports) || !isPurposeEditablePathSubset(candidate.paths, original.paths)) throw confirmationInvalid()
    if (candidate.conflicts.some(({ code, blocking }) => blocking && code === 'IMAGE_MISSING')) {
      throw new ComposeError('COMPOSE_CONFIRMATION_INVALID', 'Resolve blocking conflicts before importing this selection.')
    }
    return structuredClone(candidate)
  })
}

function isExactSubset<T extends { id?: string }>(selected: unknown, original: T[]): selected is T[] {
  if (!Array.isArray(selected) || selected.some((item) => !item || typeof item !== 'object' || Array.isArray(item) || typeof (item as { id?: unknown }).id !== 'string')) return false
  const typed = selected as T[]
  if (new Set(typed.map(({ id }) => id)).size !== typed.length) return false
  const originals = new Map(original.map((item) => [item.id, item]))
  return typed.every((item) => JSON.stringify(item) === JSON.stringify(originals.get(item.id)))
}

function isPurposeEditablePathSubset(selected: unknown, original: InventoryPath[]): selected is InventoryPath[] {
  if (!Array.isArray(selected) || selected.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) return false
  const typed = selected as InventoryPath[]
  if (new Set(typed.map(({ id }) => id)).size !== typed.length) return false
  const originals = new Map(original.map((item) => [item.id, item]))
  return typed.every((item) => {
    const offered = typeof item.id === 'string' ? originals.get(item.id) : undefined
    if (!offered || Object.keys(item).sort().join('\0') !== Object.keys(offered).sort().join('\0')) return false
    if (typeof item.purpose !== 'string' || item.purpose.length > 4096) return false
    return item.hostPath === offered.hostPath && item.containerPath === offered.containerPath && item.readOnly === offered.readOnly
  })
}

function confirmationInvalid() {
  return new ComposeError('COMPOSE_CONFIRMATION_INVALID', 'The Compose confirmation does not match the reviewed preview.')
}

function isLoopbackAddress(value: string): boolean {
  // An omitted host IP binds every interface, so it is not a loopback-only
  // publication. Only an explicit loopback address keeps exposure local.
  return value === '127.0.0.1' || value === '::1' || value === '[::1]' || value === 'localhost'
}

interface ProjectionBudget {
  remaining: number
}

/**
 * Caps a single projected value. Compose text is already size-limited, but an
 * aliased value can appear in many candidates, so each field also stays small.
 */
function boundedText(value: string): string {
  if (value.length > MAX_TEXT_LENGTH) {
    throw new ComposeError('COMPOSE_YAML_TOO_LARGE', `A Compose value exceeds ${MAX_TEXT_LENGTH} characters.`)
  }
  return value
}

/** Keeps untrusted YAML values out of warning text at unbounded length. */
function snippet(value: string): string {
  return value.length > MAX_WARNING_SNIPPET ? `${value.slice(0, MAX_WARNING_SNIPPET - 3)}...` : value
}

/**
 * Bounds the total projected inventory, not just the input text. YAML aliases
 * can repeat a value across many services, so the serialized candidate size is
 * charged against one budget for the whole preview.
 */
function chargeProjection(budget: ProjectionBudget, candidate: ComposeServiceCandidate): void {
  budget.remaining -= Buffer.byteLength(JSON.stringify(candidate), 'utf8')
  if (budget.remaining < 0) {
    throw new ComposeError('COMPOSE_YAML_TOO_LARGE', 'The Compose YAML projects too much inventory data.')
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function opaqueToken() {
  return randomBytes(32).toString('base64url')
}
