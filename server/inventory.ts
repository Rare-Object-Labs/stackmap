export const serviceStatuses = ['active', 'planned', 'paused', 'retired'] as const
export const exposures = ['local', 'vpn', 'reverse-proxy', 'public', 'unknown'] as const
export const hostTypes = [
  'physical',
  'virtual-machine',
  'container-host',
  'nas',
  'other',
  'unknown',
] as const
export const portProtocols = ['tcp', 'udp', 'both', 'unknown'] as const
export const observationSources = ['sync', 'manual', 'legacy'] as const
export const portObservations = ['observed', 'none', 'unknown'] as const
export const mountObservations = ['bind', 'named-volume', 'none', 'secret-only', 'unknown'] as const
export const networkObservations = ['observed', 'host', 'none', 'unknown'] as const

export type ServiceStatus = (typeof serviceStatuses)[number]
export type Exposure = (typeof exposures)[number]
export type HostType = (typeof hostTypes)[number]
export type PortProtocol = (typeof portProtocols)[number]
export type ObservationSource = (typeof observationSources)[number]
export type PortObservation = (typeof portObservations)[number]
export type MountObservation = (typeof mountObservations)[number]
export type NetworkObservation = (typeof networkObservations)[number]

export interface ServiceObservation {
  source: ObservationSource
  containerPresent: boolean
  ports: PortObservation
  mounts: MountObservation
  network: NetworkObservation
  lastSeenAt?: string
  updatedAt: string
}

export interface InventoryHost {
  id: string
  name: string
  type: HostType
  ipAddress: string
  operatingSystem: string
  notes: string
  revision: number
  createdAt: string
  updatedAt: string
}

export interface InventoryPort {
  id: string
  hostPort?: number
  containerPort?: number
  protocol: PortProtocol
  description: string
}

export interface InventoryPath {
  id: string
  hostPath: string
  containerPath: string
  purpose: string
  readOnly: boolean
}

export interface InventoryService {
  id: string
  name: string
  containerName: string
  dockerImage: string
  description: string
  applicationUrl: string
  status: ServiceStatus
  hostId?: string
  internalUrl: string
  ports: InventoryPort[]
  paths: InventoryPath[]
  network: string
  exposure: Exposure
  dependencyIds: string[]
  notes: string
  revision: number
  createdAt: string
  updatedAt: string
  observation?: ServiceObservation
}

export type NewInventoryHost = Omit<InventoryHost, 'revision'>
export type NewInventoryService = Omit<InventoryService, 'revision'>
