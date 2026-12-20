import type { Service } from '../domain/types'
import { portProtocolsOverlap } from '../domain/serviceUtils'
import type { ComposePreview, ComposeServiceCandidate } from './composeImport'

const DYNAMIC_CONFLICT_CODES = new Set([
  'CONTAINER_NAME_DUPLICATE',
  'HOST_PORT_CONFLICT',
  'DISCOVERED_CONTAINER_NAME_DUPLICATE',
  'NETWORK_SELECTION_REQUIRED',
])

export function recomputeComposeConflicts(
  preview: ComposePreview,
  inventoryServices: Service[],
  selectedServiceIds: string[],
): ComposePreview {
  const selected = new Set(selectedServiceIds)
  const services = preview.services.map((service) => ({
    ...service,
    conflicts: service.conflicts.filter(({ code }) => !DYNAMIC_CONFLICT_CODES.has(code)),
    alreadyExists: false,
  }))

  for (const service of services) addInventoryConflicts(service, inventoryServices)
  services.forEach((service, index) => {
    for (const other of services.slice(index + 1)) {
      if (service.containerName.trim().toLowerCase() === other.containerName.trim().toLowerCase()) {
        service.conflicts.push({ code: 'DISCOVERED_CONTAINER_NAME_DUPLICATE', message: `Also defined as ${other.sourceService}.`, blocking: true })
        other.conflicts.push({ code: 'DISCOVERED_CONTAINER_NAME_DUPLICATE', message: `Also defined as ${service.sourceService}.`, blocking: true })
      }
    }
    if (!selected.has(service.id)) return
    if (service.networkOptions.length > 1 && !service.network) {
      service.conflicts.push({ code: 'NETWORK_SELECTION_REQUIRED', message: 'Select one Compose network before import.', blocking: true })
    }
  })

  return { ...preview, services }
}

function addInventoryConflicts(service: ComposeServiceCandidate, inventoryServices: Service[]) {
  const hostId = service.hostId ?? ''
  const duplicates = inventoryServices.filter((existing) =>
    (!hostId || existing.hostId === hostId) &&
    existing.containerName.trim().toLowerCase() === service.containerName.trim().toLowerCase())
  service.alreadyExists = duplicates.length > 0
  if (duplicates.length) {
    service.conflicts.push({ code: 'CONTAINER_NAME_DUPLICATE', message: `Container name matches ${duplicates.map(({ name }) => name).join(', ')}.`, blocking: true })
  }
  for (const port of service.ports) {
    if (port.hostPort === undefined) continue
    for (const existing of inventoryServices) {
      if (hostId && existing.hostId !== hostId) continue
      for (const existingPort of existing.ports) {
        if (port.hostPort === existingPort.hostPort && portProtocolsOverlap(port.protocol, existingPort.protocol)) {
          service.conflicts.push({ code: 'HOST_PORT_CONFLICT', message: `${port.hostPort}/${port.protocol} overlaps ${existing.name}.`, blocking: false })
        }
      }
    }
  }
}
