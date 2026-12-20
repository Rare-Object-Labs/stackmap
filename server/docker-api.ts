import type { FastifyInstance } from 'fastify'
import type { DockerTargetConfig } from './config.js'
import { DockerDiscoveryService, DockerError } from './docker.js'
import type { DockerSyncService } from './docker-sync.js'

export interface DockerSyncRegistration {
  target: DockerTargetConfig
  service: DockerSyncService
}

export function registerDockerApi(
  app: FastifyInstance,
  service?: DockerDiscoveryService,
  syncs: DockerSyncRegistration[] = [],
) {
  app.get('/api/v1/docker/status', async () => ({
    data: service ? service.status() : { enabled: false, targets: [] },
  }))
  app.get('/api/v1/docker/sync/status', async () => ({
    data: {
      enabled: syncs.length > 0,
      targets: syncs.map(({ target, service: sync }) => ({ id: target.id, name: target.name, status: sync.status() })),
    },
  }))
  if (syncs.length) {
    app.post('/api/v1/docker/sync', async (request) => {
      const body = exact(request.body, ['targetId'])
      if (typeof body.targetId !== 'string' || !body.targetId.trim()) {
        throw new DockerError('DOCKER_TARGET_INVALID', 'Select a configured Docker target.')
      }
      const entry = syncs.find(({ target }) => target.id === body.targetId)
      if (!entry) throw new DockerError('DOCKER_TARGET_INVALID', 'Select a configured Docker target.')
      return { data: await entry.service.syncNow() }
    })
  }
  if (!service) return
  app.post('/api/v1/docker/previews', async (request) => {
    const body = exact(request.body, ['targetId'])
    if (typeof body.targetId !== 'string' || !body.targetId.trim()) {
      throw new DockerError('DOCKER_TARGET_INVALID', 'Select a configured Docker target.')
    }
    return { data: await service.preview(body.targetId) }
  })
  app.post('/api/v1/docker/imports', { bodyLimit: 10 * 1024 * 1024 }, async (request) => {
    const body = exact(request.body, ['previewToken', 'expectedInventoryRevision', 'selectedServices', 'acknowledged'])
    if (
      typeof body.previewToken !== 'string' ||
      !Number.isSafeInteger(body.expectedInventoryRevision) ||
      Number(body.expectedInventoryRevision) < 0 ||
      !Array.isArray(body.selectedServices) ||
      body.acknowledged !== true
    ) {
      throw new DockerError('DOCKER_CONFIRMATION_INVALID', 'The Docker confirmation is invalid.')
    }
    return { data: service.confirm(body.previewToken, Number(body.expectedInventoryRevision), body.selectedServices) }
  })
  app.delete('/api/v1/docker/previews/:token', async (request) => {
    service.cancelPreview((request.params as { token: string }).token)
    return { data: null }
  })
  app.addHook('onClose', async () => service.clear())
}

function exact(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DockerError('DOCKER_REQUEST_INVALID', 'The Docker request is invalid.')
  }
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== keys.length || Object.keys(record).some((key) => !keys.includes(key))) {
    throw new DockerError('DOCKER_REQUEST_INVALID', 'The Docker request is invalid.')
  }
  return record
}
