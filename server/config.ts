import path from 'node:path'

export interface DockerTargetConfig {
  id: string
  name: string
  url: string
  token?: string
}

export interface PortainerSyncConfig {
  enabled: boolean
  token?: string
  intervalMs: number
}

export interface DockerSyncConfig {
  enabled: boolean
  intervalMs: number
}

export interface ServerConfig {
  databasePath: string
  host: string
  port: number
  staticRoot: string
  portainerUrl?: string
  dockerTargets: DockerTargetConfig[]
  portainerSync: PortainerSyncConfig
  dockerSync: DockerSyncConfig
}

export function loadConfig(
  environment: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): ServerConfig {
  const production = environment.NODE_ENV === 'production'
  const port = Number(environment.PORT ?? 8080)

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535')
  }

  const portainerUrl = parsePortainerUrl(environment.STACKMAP_PORTAINER_URL)
  const dockerTargets = parseDockerTargets(environment.STACKMAP_DOCKER_TARGETS)
  const portainerSync = parsePortainerSync(environment, portainerUrl)
  const dockerSync = parseDockerSync(environment, dockerTargets)

  return {
    databasePath:
      environment.STACKMAP_DB_PATH ??
      (production ? '/config/stackmap.db' : path.join(cwd, '.data', 'stackmap.db')),
    host: environment.HOST ?? '0.0.0.0',
    port,
    staticRoot: path.resolve(environment.STACKMAP_STATIC_ROOT ?? path.join(cwd, 'dist')),
    dockerTargets,
    portainerSync,
    dockerSync,
    ...(portainerUrl ? { portainerUrl } : {}),
  }
}

function parsePortainerUrl(value: string | undefined): string | undefined {
  if (value === undefined || !value.trim()) return undefined
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('STACKMAP_PORTAINER_URL must be a valid HTTP or HTTPS URL')
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('STACKMAP_PORTAINER_URL must be an HTTP or HTTPS URL without credentials, query, or fragment')
  }
  return parsed.toString().replace(/\/$/, '')
}

const DEFAULT_SYNC_INTERVAL_MS = 5 * 60 * 1000
const MIN_SYNC_INTERVAL_MS = 60 * 1000
const MAX_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000

function parsePortainerSync(environment: NodeJS.ProcessEnv, portainerUrl: string | undefined): PortainerSyncConfig {
  const enabled = parseBooleanFlag(environment.STACKMAP_PORTAINER_SYNC_ENABLED, 'STACKMAP_PORTAINER_SYNC_ENABLED')
  const rawToken = environment.STACKMAP_PORTAINER_TOKEN
  const token = rawToken === undefined ? undefined : rawToken.trim()
  if (token !== undefined && (!token || token.length > 4096)) {
    throw new Error('STACKMAP_PORTAINER_TOKEN must be a non-empty string of at most 4096 characters')
  }
  const intervalMs = environment.STACKMAP_PORTAINER_SYNC_INTERVAL_MS === undefined || environment.STACKMAP_PORTAINER_SYNC_INTERVAL_MS === ''
    ? DEFAULT_SYNC_INTERVAL_MS
    : Number(environment.STACKMAP_PORTAINER_SYNC_INTERVAL_MS)
  if (!Number.isSafeInteger(intervalMs) || intervalMs < MIN_SYNC_INTERVAL_MS || intervalMs > MAX_SYNC_INTERVAL_MS) {
    throw new Error(`STACKMAP_PORTAINER_SYNC_INTERVAL_MS must be an integer between ${MIN_SYNC_INTERVAL_MS} and ${MAX_SYNC_INTERVAL_MS}`)
  }
  if (enabled && (!portainerUrl || !token)) {
    throw new Error('STACKMAP_PORTAINER_SYNC_ENABLED requires STACKMAP_PORTAINER_URL and STACKMAP_PORTAINER_TOKEN')
  }
  return { enabled, ...(token ? { token } : {}), intervalMs }
}

function parseDockerSync(environment: NodeJS.ProcessEnv, targets: DockerTargetConfig[]): DockerSyncConfig {
  const enabled = parseBooleanFlag(environment.STACKMAP_DOCKER_SYNC_ENABLED, 'STACKMAP_DOCKER_SYNC_ENABLED')
  const raw = environment.STACKMAP_DOCKER_SYNC_INTERVAL_MS
  const intervalMs = raw === undefined || raw === '' ? DEFAULT_SYNC_INTERVAL_MS : Number(raw)
  if (!Number.isSafeInteger(intervalMs) || intervalMs < MIN_SYNC_INTERVAL_MS || intervalMs > MAX_SYNC_INTERVAL_MS) {
    throw new Error(`STACKMAP_DOCKER_SYNC_INTERVAL_MS must be an integer between ${MIN_SYNC_INTERVAL_MS} and ${MAX_SYNC_INTERVAL_MS}`)
  }
  if (enabled && targets.length === 0) {
    throw new Error('STACKMAP_DOCKER_SYNC_ENABLED requires at least one STACKMAP_DOCKER_TARGETS entry')
  }
  return { enabled, intervalMs }
}

function parseBooleanFlag(value: string | undefined, name: string): boolean {
  if (value === undefined || value === '' || value === 'false') return false
  if (value === 'true') return true
  throw new Error(`${name} must be true or false`)
}

const DOCKER_TARGET_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_DOCKER_TARGETS = 20

export function parseDockerTargets(value: string | undefined): DockerTargetConfig[] {
  if (value === undefined || !value.trim()) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error('STACKMAP_DOCKER_TARGETS must be valid JSON')
  }
  if (!Array.isArray(parsed)) throw new Error('STACKMAP_DOCKER_TARGETS must be a JSON array')
  if (parsed.length > MAX_DOCKER_TARGETS) {
    throw new Error(`STACKMAP_DOCKER_TARGETS supports at most ${MAX_DOCKER_TARGETS} targets`)
  }
  const ids = new Set<string>()
  return parsed.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`STACKMAP_DOCKER_TARGETS[${index}] must be an object`)
    }
    const record = item as Record<string, unknown>
    const unexpected = Object.keys(record).filter((key) => !['id', 'name', 'url', 'token'].includes(key))
    if (unexpected.length) {
      throw new Error(`STACKMAP_DOCKER_TARGETS[${index}] has unsupported keys`)
    }
    if (typeof record.id !== 'string' || !DOCKER_TARGET_ID.test(record.id)) {
      throw new Error(`STACKMAP_DOCKER_TARGETS[${index}].id must match ${DOCKER_TARGET_ID}`)
    }
    if (ids.has(record.id)) throw new Error('STACKMAP_DOCKER_TARGETS ids must be unique')
    ids.add(record.id)
    if (typeof record.name !== 'string' || !record.name.trim() || record.name.length > 80) {
      throw new Error(`STACKMAP_DOCKER_TARGETS[${index}].name must be a non-empty string of at most 80 characters`)
    }
    if (record.token !== undefined && (typeof record.token !== 'string' || !record.token.trim() || record.token.length > 4096)) {
      throw new Error(`STACKMAP_DOCKER_TARGETS[${index}].token must be a non-empty string of at most 4096 characters`)
    }
    return {
      id: record.id,
      name: record.name.trim(),
      url: parseDockerTargetUrl(record.url, index),
      ...(record.token === undefined ? {} : { token: record.token as string }),
    }
  })
}

function parseDockerTargetUrl(value: unknown, index: number): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`STACKMAP_DOCKER_TARGETS[${index}].url must be a non-empty URL`)
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`STACKMAP_DOCKER_TARGETS[${index}].url must be a valid HTTP or HTTPS URL`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`STACKMAP_DOCKER_TARGETS[${index}].url must be an HTTP or HTTPS URL without credentials, query, or fragment`)
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(`STACKMAP_DOCKER_TARGETS[${index}].url must not include a path`)
  }
  // Plain HTTP is only permitted for a literal loopback address. Remote Docker
  // endpoints must use HTTPS so inventory data is never sent in clear text.
  if (parsed.protocol === 'http:' && !isLiteralLoopback(parsed.hostname)) {
    throw new Error(`STACKMAP_DOCKER_TARGETS[${index}].url must use HTTPS unless it targets 127.0.0.1 or ::1`)
  }
  return parsed.origin
}

function isLiteralLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host === '127.0.0.1' || host === '::1'
}
