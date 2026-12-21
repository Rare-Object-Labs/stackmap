import { isDockerCompatibleEnvironment, type PreviewClient } from './portainer.js'
import type { SqliteInventoryRepository } from './repository.js'
import {
  DiscoverySyncError,
  DiscoverySyncService,
  type DiscoverySyncErrorCode,
  type DiscoverySyncOptions,
  type DiscoverySyncStatus,
} from './discovery-sync.js'

export type PortainerSyncErrorCode = DiscoverySyncErrorCode
export type PortainerSyncStatus = DiscoverySyncStatus
export type PortainerSyncOptions = DiscoverySyncOptions
export { DiscoverySyncError as PortainerSyncError }

/**
 * Portainer reconciliation source. Behavior is unchanged from the original
 * Portainer-only implementation; the shared engine lives in discovery-sync.ts.
 */
export class PortainerSyncService extends DiscoverySyncService {
  constructor(
    client: PreviewClient,
    token: string,
    repository: SqliteInventoryRepository,
    origin: string,
    options: DiscoverySyncOptions = {},
  ) {
    super({
      client,
      token,
      origin,
      label: 'Portainer',
      codePrefix: 'PORTAINER',
      environmentFilter: isDockerCompatibleEnvironment,
    }, repository, options)
  }
}
