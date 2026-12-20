import type { DockerTargetConfig } from './config.js'
import {
  PortainerPreviewService,
  type DockerContainer,
  type DockerInfo,
  type DockerVersion,
  type PortainerEndpoint,
  type PortainerPreview,
  type PreviewClient,
} from './portainer.js'
import type { InventorySnapshot, SqliteInventoryRepository } from './repository.js'

const REQUEST_TIMEOUT_MS = 10_000
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024
const MAX_CONTAINERS = 5_000
const DOCKER_ENVIRONMENT_ID = 1

const ALLOWED_PATHS = new Set(['/info', '/version', '/containers/json?all=true'])

export type DockerFetcher = (input: string, init: RequestInit) => Promise<Response>

export interface DockerTargetSummary {
  id: string
  name: string
}

export class DockerError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message)
  }
}

export class DockerEngineClient implements PreviewClient {
  private readonly origin: string

  constructor(
    private readonly target: DockerTargetConfig,
    private readonly fetcher: DockerFetcher = fetch,
    private readonly timeoutMs = REQUEST_TIMEOUT_MS,
  ) {
    this.origin = new URL(target.url).origin
  }

  async environments(): Promise<PortainerEndpoint[]> {
    return [{
      id: DOCKER_ENVIRONMENT_ID,
      name: this.target.name,
      containerEngine: 'docker',
      publicUrl: this.target.url,
    }]
  }

  info(): Promise<DockerInfo> {
    return this.get('/info', projectInfo)
  }

  version(): Promise<DockerVersion> {
    return this.get('/version', projectVersion)
  }

  containers(): Promise<DockerContainer[]> {
    return this.get('/containers/json?all=true', (value) => projectContainers(value, this.target.id))
  }

  private async get<T>(path: string, project: (value: unknown) => T): Promise<T> {
    if (!ALLOWED_PATHS.has(path)) {
      throw new DockerError('DOCKER_REQUEST_REJECTED', 'StackMap blocked an unsupported Docker API request.')
    }
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs)
    const headers: Record<string, string> = { accept: 'application/json' }
    if (this.target.token) headers.authorization = `Bearer ${this.target.token}`
    let response: Response
    try {
      response = await this.fetcher(`${this.origin}${path}`, {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
        headers,
      })
    } catch {
      throw new DockerError('DOCKER_UNREACHABLE', `StackMap could not reach the ${this.target.name} Docker endpoint securely.`)
    } finally {
      clearTimeout(timeout)
    }
    if (response.status === 401 || response.status === 403) {
      throw new DockerError('DOCKER_AUTH_FAILED', `The ${this.target.name} Docker endpoint rejected the configured credentials.`)
    }
    if (!response.ok) {
      throw new DockerError('DOCKER_UPSTREAM_ERROR', `The ${this.target.name} Docker endpoint could not complete discovery.`)
    }
    if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      throw new DockerError('DOCKER_INVALID_RESPONSE', `The ${this.target.name} Docker endpoint returned an invalid response.`)
    }
    const contentLength = Number(response.headers.get('content-length') ?? 0)
    if (contentLength > MAX_RESPONSE_BYTES) {
      throw new DockerError('DOCKER_RESPONSE_TOO_LARGE', `The ${this.target.name} Docker endpoint returned too much data.`)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > MAX_RESPONSE_BYTES) {
      throw new DockerError('DOCKER_RESPONSE_TOO_LARGE', `The ${this.target.name} Docker endpoint returned too much data.`)
    }
    let value: unknown
    try {
      value = JSON.parse(new TextDecoder().decode(bytes))
    } catch {
      throw new DockerError('DOCKER_INVALID_RESPONSE', `The ${this.target.name} Docker endpoint returned an invalid response.`)
    }
    try {
      return project(value)
    } catch (error) {
      if (error instanceof DockerError) throw error
      throw new DockerError('DOCKER_INVALID_RESPONSE', `The ${this.target.name} Docker endpoint returned an invalid response.`)
    }
  }
}

interface StoredPreview {
  targetId: string
}

/**
 * Read-only Docker quantity discovery. Only the three fixed inventory endpoints
 * are requested for a target configured by the operator; no Docker socket,
 * generic proxying, or client-supplied URL/path is supported.
 */
export class DockerDiscoveryService {
  private readonly services = new Map<string, PortainerPreviewService>()
  private readonly previews = new Map<string, StoredPreview>()

  constructor(
    private readonly targets: DockerTargetConfig[],
    snapshot: () => InventorySnapshot,
    repository: SqliteInventoryRepository,
    fetcher?: DockerFetcher,
  ) {
    for (const target of targets) {
      this.services.set(target.id, new PortainerPreviewService(
        new DockerEngineClient(target, fetcher),
        snapshot,
        Date.now,
        undefined,
        `docker:${target.id}`,
        repository,
      ))
    }
  }

  status() {
    return {
      enabled: this.targets.length > 0,
      targets: this.targets.map(({ id, name }): DockerTargetSummary => ({ id, name })),
    }
  }

  async preview(targetId: string): Promise<PortainerPreview> {
    const service = this.services.get(targetId)
    if (!service) throw new DockerError('DOCKER_TARGET_INVALID', 'Select a configured Docker target.')
    try {
      const session = await service.connect('')
      const preview = await service.preview(session.sessionToken, [DOCKER_ENVIRONMENT_ID])
      this.previews.set(preview.previewToken, { targetId })
      return preview
    } catch (error) {
      throw normalizeDockerError(error)
    }
  }

  confirm(previewToken: string, expectedRevision: number, selected: unknown) {
    const stored = this.previews.get(previewToken)
    const service = stored ? this.services.get(stored.targetId) : undefined
    if (!stored || !service) throw new DockerError('DOCKER_PREVIEW_INVALID', 'The Docker preview is invalid or expired. Discover again.')
    try {
      const result = service.confirm(previewToken, expectedRevision, selected)
      this.previews.delete(previewToken)
      return result
    } catch (error) {
      const normalized = normalizeDockerError(error)
      if (['DOCKER_PREVIEW_INVALID', 'DOCKER_PREVIEW_STALE', 'DOCKER_ALREADY_BOUND'].includes(normalized.code)) {
        this.previews.delete(previewToken)
      }
      throw normalized
    }
  }

  cancelPreview(token: string) {
    const stored = this.previews.get(token)
    this.previews.delete(token)
    if (stored) this.services.get(stored.targetId)?.cancelPreview(token)
  }

  clear() {
    for (const service of this.services.values()) service.clear()
    this.previews.clear()
  }
}

export function dockerApiError(error: unknown) {
  if (!(error instanceof DockerError)) return undefined
  const status = error.code === 'DOCKER_AUTH_FAILED' ? 401
    : error.code === 'DOCKER_CAPACITY' ? 503
      : ['DOCKER_PREVIEW_INVALID', 'DOCKER_PREVIEW_STALE', 'DOCKER_ALREADY_BOUND'].includes(error.code) ? 409
        : error.code.includes('INVALID') || error.code.includes('REQUIRED') ? 400 : 502
  return { status, code: error.code, message: error.message }
}

function normalizeDockerError(error: unknown): DockerError {
  if (error instanceof DockerError) return error
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string'
      ? error.code.replace(/^PORTAINER_/, 'DOCKER_')
      : 'DOCKER_UPSTREAM_ERROR'
    return new DockerError(code, error.message.replaceAll('Portainer', 'Docker'))
  }
  return new DockerError('DOCKER_UPSTREAM_ERROR', 'Docker discovery failed.')
}

function projectInfo(value: unknown): DockerInfo {
  const record = object(value)
  return {
    name: string(record.Name),
    operatingSystem: string(record.OperatingSystem),
    osType: string(record.OSType),
    architecture: string(record.Architecture),
  }
}

function projectVersion(value: unknown): DockerVersion {
  const record = object(value)
  return { version: string(record.Version), apiVersion: string(record.ApiVersion) }
}

function projectContainers(value: unknown, targetId: string): DockerContainer[] {
  if (!Array.isArray(value) || value.length > MAX_CONTAINERS) {
    throw new DockerError('DOCKER_INVALID_RESPONSE', `The ${targetId} Docker endpoint returned an invalid container list.`)
  }
  return value.map((item) => {
    const record = object(item)
    const networkSettings = object(record.NetworkSettings)
    const networks = object(networkSettings.Networks)
    const mounts = record.Mounts === undefined ? [] : array(record.Mounts)
    return {
      id: nonBlank(record.Id),
      names: strings(record.Names),
      image: string(record.Image),
      state: string(record.State),
      ports: array(record.Ports).map(projectPort),
      // Only bind mount source/destination/access mode is retained. Docker may
      // return additional fields; environment variables and labels are never read.
      mounts: mounts.map((mount) => {
        const value = object(mount)
        return {
          type: string(value.Type),
          source: string(value.Source),
          destination: string(value.Destination),
          readWrite: boolean(value.RW),
        }
      }),
      networks: Object.keys(networks).sort((left, right) => left.localeCompare(right)),
    }
  })
}

function projectPort(value: unknown): DockerContainer['ports'][number] {
  const port = object(value)
  return {
    privatePort: portNumber(port.PrivatePort),
    ...(port.PublicPort === undefined || port.PublicPort === null ? {} : { publicPort: portNumber(port.PublicPort) }),
    type: string(port.Type),
    ip: port.IP === undefined ? '' : string(port.IP),
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value as Record<string, unknown>
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) invalid()
  return value
}

function string(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096) invalid()
  return value
}

function nonBlank(value: unknown): string {
  const result = string(value)
  if (!result.trim()) invalid()
  return result
}

function strings(value: unknown): string[] {
  return array(value).map(string)
}

function portNumber(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > 65_535) invalid()
  return Number(value)
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') invalid()
  return value
}

function invalid(): never {
  throw new DockerError('DOCKER_INVALID_RESPONSE', 'The Docker endpoint returned an invalid response.')
}
