import type { DockerTargetConfig } from './config.js'
import {
  DiscoverySyncError,
  DiscoverySyncService,
  type DiscoverySyncOptions,
  type DiscoverySyncStatus,
} from './discovery-sync.js'
import { isDockerCompatibleEnvironment, type PreviewClient } from './portainer.js'
import type { SqliteInventoryRepository } from './repository.js'

export type DockerSyncStatus = DiscoverySyncStatus

export const dockerSyncOrigin = (targetId: string): string => `docker:${targetId}`

/**
 * Continuous, opt-in reconciliation for one operator-configured Docker target.
 * It reuses the same restricted Docker client and provider-neutral plan engine
 * as Portainer sync: read-only allowlisted endpoints, transactional apply,
 * manual-field preservation, and no delete or retire.
 */
export class DockerSyncService extends DiscoverySyncService {
  constructor(
    target: DockerTargetConfig,
    client: PreviewClient,
    repository: SqliteInventoryRepository,
    options: DiscoverySyncOptions = {},
  ) {
    super({
      client,
      token: target.token ?? '',
      origin: dockerSyncOrigin(target.id),
      label: `Docker (${target.name})`,
      codePrefix: 'DOCKER',
      environmentFilter: isDockerCompatibleEnvironment,
    }, repository, options)
  }
}

export function dockerSyncApiError(error: unknown) {
  if (!(error instanceof DiscoverySyncError) || !error.code.startsWith('DOCKER_SYNC_')) return undefined
  const status = error.code === 'DOCKER_SYNC_BUSY' || error.code === 'DOCKER_SYNC_STALE'
    ? 409
    : error.code === 'DOCKER_SYNC_REQUEST_INVALID' ? 400 : 502
  return { status, code: error.code, message: error.message }
}
