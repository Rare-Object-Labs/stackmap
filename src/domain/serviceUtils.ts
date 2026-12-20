import type { Host, PathMapping, Service, ServiceFilters, ServicePort } from './types'
import { createUuid } from '../utils/uuid'

export function missingServiceFields(service: Service): string[] {
  // A planned or retired record is intentionally not yet (or no longer) deployed.
  if (service.status === 'planned' || service.status === 'retired') return []
  const observation = service.observation
  // A paused service is stopped: its runtime ports are not observable, so their
  // absence is "not applicable now", not an incomplete record.
  const stopped = service.status === 'paused'
  const missing: string[] = []
  if (!service.hostId) missing.push('host')
  if (!service.ports.length && observation?.ports !== 'none' && observation?.network !== 'host' && !stopped) missing.push('ports')
  if (
    !hasConfigurationPath(service.paths) &&
    observation?.mounts !== 'none' &&
    observation?.mounts !== 'named-volume' &&
    observation?.mounts !== 'secret-only'
  ) missing.push('configuration path')
  if (!service.network.trim() && observation?.network !== 'none' && observation?.network !== 'host') missing.push('network')
  return missing
}

/**
 * Enrichment fields that do not invalidate an otherwise trustworthy record:
 * exposure is a human classification, and an internal URL only matters behind
 * a reverse proxy.
 */
export function classificationServiceFields(service: Service): string[] {
  if (service.status === 'retired' || service.status === 'planned') return []
  const fields: string[] = []
  if (service.exposure === 'unknown' && (service.ports.length > 0 || service.applicationUrl.trim())) fields.push('exposure')
  if (!service.internalUrl.trim() && service.exposure === 'reverse-proxy') fields.push('internal URL')
  return fields
}

export type PathStyle = 'absolute' | 'relative'

export interface PathWarnings {
  incompleteMappingIds: string[]
  mixedHostPaths: boolean
  mixedContainerPaths: boolean
  missingConfiguration: boolean
}

export function isAbsolutePath(path: string): boolean {
  const value = path.trim()
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

function hasMixedStyles(paths: string[]): boolean {
  const styles = new Set<PathStyle>(
    paths.filter((path) => path.trim()).map((path) => (isAbsolutePath(path) ? 'absolute' : 'relative')),
  )
  return styles.size > 1
}

export function hasConfigurationPath(paths: PathMapping[]): boolean {
  return paths.some((path) => path.purpose.toLowerCase().includes('config'))
}

export function getPathWarnings(paths: PathMapping[]): PathWarnings {
  return {
    incompleteMappingIds: paths
      .filter((path) => Boolean(path.hostPath.trim()) !== Boolean(path.containerPath.trim()))
      .map((path) => path.id),
    mixedHostPaths: hasMixedStyles(paths.map((path) => path.hostPath)),
    mixedContainerPaths: hasMixedStyles(paths.map((path) => path.containerPath)),
    missingConfiguration: !hasConfigurationPath(paths),
  }
}

export function portProtocolsOverlap(left: ServicePort['protocol'], right: ServicePort['protocol']) {
  if (left === 'unknown' || right === 'unknown') return left === right
  return left === 'both' || right === 'both' || left === right
}

export function duplicatePortServiceIds(services: Service[]): Set<string> {
  const duplicateIds = new Set<string>()
  const assignments = services.flatMap((service) =>
    service.hostId
      ? service.ports
          .filter((port) => port.hostPort !== undefined)
          .map((port, portIndex) => ({ service, port, portIndex }))
      : [],
  )

  assignments.forEach((assignment, index) => {
    assignments.slice(index + 1).forEach((candidate) => {
      if (
        assignment.service.hostId === candidate.service.hostId &&
        assignment.port.hostPort === candidate.port.hostPort &&
        portProtocolsOverlap(assignment.port.protocol, candidate.port.protocol) &&
        (assignment.service.id !== candidate.service.id ||
          assignment.portIndex !== candidate.portIndex)
      ) {
        duplicateIds.add(assignment.service.id)
        duplicateIds.add(candidate.service.id)
      }
    })
  })
  return duplicateIds
}

export function duplicateContainerNameServiceIds(services: Service[]): Set<string> {
  const duplicateIds = new Set<string>()
  const assignments = new Map<string, string[]>()

  services.forEach((service) => {
    const containerName = service.containerName.trim().toLowerCase()
    if (!service.hostId || !containerName || service.status === 'retired') return
    const key = `${service.hostId}\u0000${containerName}`
    assignments.set(key, [...(assignments.get(key) ?? []), service.id])
  })

  assignments.forEach((ids) => {
    if (ids.length > 1) ids.forEach((id) => duplicateIds.add(id))
  })

  return duplicateIds
}

export function filterServices(
  services: Service[],
  hosts: Host[],
  filters: ServiceFilters,
): Service[] {
  const hostNames = new Map(hosts.map((host) => [host.id, host.name.toLowerCase()]))
  const query = filters.query.trim().toLowerCase()

  return services.filter((service) => {
    const searchable = [
      service.name,
      service.containerName,
      service.dockerImage,
      service.description,
      service.applicationUrl,
      service.internalUrl,
      ...service.paths.flatMap((path) => [path.hostPath, path.containerPath, path.purpose]),
      service.network,
      service.notes,
      service.hostId ? hostNames.get(service.hostId) : '',
      ...service.ports.flatMap((port) => [
        port.hostPort?.toString(),
        port.containerPort?.toString(),
        port.description,
      ]),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()

    return (
      (!query || searchable.includes(query)) &&
      (filters.status === 'all' || service.status === filters.status) &&
      (filters.hostId === 'all' || service.hostId === filters.hostId) &&
      (filters.network === 'all' || service.network === filters.network) &&
      (filters.exposure === 'all' || service.exposure === filters.exposure)
    )
  })
}

export function createService(name: string): Service {
  const timestamp = new Date().toISOString()
  return {
    id: createUuid(),
    name: name.trim(),
    containerName: '',
    dockerImage: '',
    description: '',
    applicationUrl: '',
    status: 'active',
    internalUrl: '',
    ports: [],
    paths: [],
    network: '',
    exposure: 'unknown',
    dependencyIds: [],
    notes: '',
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}
