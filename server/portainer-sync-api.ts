import type { FastifyInstance } from 'fastify'
import { PortainerSyncError, PortainerSyncService } from './portainer-sync.js'

export function registerPortainerSyncApi(app: FastifyInstance, service?: PortainerSyncService) {
  app.get('/api/v1/portainer/sync/status', async () => ({
    data: service
      ? service.status()
      : { enabled: false, running: false, intervalMs: 0, lastError: '', consecutiveFailures: 0, backoffMs: 0, summary: {} },
  }))
  if (!service) return
  app.post('/api/v1/portainer/sync', async (request) => {
    if (request.body && (typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length)) {
      throw new PortainerSyncError('PORTAINER_SYNC_REQUEST_INVALID', 'The sync request is invalid.')
    }
    return { data: await service.syncNow() }
  })
}

export function portainerSyncApiError(error: unknown) {
  if (!(error instanceof PortainerSyncError) || !error.code.startsWith('PORTAINER_SYNC_')) return undefined
  const status = error.code === 'PORTAINER_SYNC_BUSY' || error.code === 'PORTAINER_SYNC_STALE' ? 409
    : error.code === 'PORTAINER_SYNC_REQUEST_INVALID' ? 400
      : 502
  return { status, code: error.code, message: error.message }
}
