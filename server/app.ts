import fs from 'node:fs'
import path from 'node:path'
import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyInstance } from 'fastify'
import type { StackMapDatabase } from './database.js'
import { registerInventoryApi, sendApiError } from './inventory-api.js'
import { backupApiError, registerBackupApi } from './backup-api.js'
import { SqliteInventoryRepository } from './repository.js'
import { applicationVersion } from './version.js'
import { portainerApiError, registerPortainerApi } from './portainer-api.js'
import { PortainerClient, PortainerPreviewService, type PortainerFetcher } from './portainer.js'
import type { DockerTargetConfig } from './config.js'
import { DockerDiscoveryService, DockerEngineClient, dockerApiError, type DockerFetcher } from './docker.js'
import { registerDockerApi } from './docker-api.js'
import { DockerSyncService, dockerSyncApiError } from './docker-sync.js'
import { ComposePreviewService } from './compose.js'
import { composeApiError, registerComposeApi } from './compose-api.js'
import { PortainerSyncService } from './portainer-sync.js'
import { portainerSyncApiError, registerPortainerSyncApi } from './portainer-sync-api.js'
import { cloudflareApiError, registerCloudflareApi } from './cloudflare-api.js'

export interface BuildAppOptions {
  database: StackMapDatabase
  staticRoot: string
  logger?: boolean
  portainerUrl?: string
  portainerFetcher?: PortainerFetcher
  portainerToken?: string
  portainerSyncEnabled?: boolean
  portainerSyncIntervalMs?: number
  dockerTargets?: DockerTargetConfig[]
  dockerFetcher?: DockerFetcher
  dockerSyncEnabled?: boolean
  dockerSyncIntervalMs?: number
}

function isApiRequest(url: string): boolean {
  return url === '/api' || url.startsWith('/api/')
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger ?? false })
  app.setErrorHandler(async (error, request, reply) => {
    if (isApiRequest(request.url)) {
      const backupError = backupApiError(error)
      if (backupError) return reply.code(backupError.status).send({
        error: { code: backupError.code, message: backupError.message, requestId: request.id },
      })
      const composeError = composeApiError(error)
      if (composeError) return reply.code(composeError.status).send({ error: { code: composeError.code, message: composeError.message, requestId: request.id } })
      const dockerSyncError = dockerSyncApiError(error)
      if (dockerSyncError) return reply.code(dockerSyncError.status).send({ error: { code: dockerSyncError.code, message: dockerSyncError.message, requestId: request.id } })
      const dockerError = dockerApiError(error)
      if (dockerError) return reply.code(dockerError.status).send({ error: { code: dockerError.code, message: dockerError.message, requestId: request.id } })
      const cloudflareError = cloudflareApiError(error)
      if (cloudflareError) return reply.code(cloudflareError.status).send({ error: { code: cloudflareError.code, message: cloudflareError.message, requestId: request.id } })
      const syncError = portainerSyncApiError(error)
      if (syncError) return reply.code(syncError.status).send({ error: { code: syncError.code, message: syncError.message, requestId: request.id } })
      const portainerError = portainerApiError(error)
      if (portainerError) return reply.code(portainerError.status).send({ error: { code: portainerError.code, message: portainerError.message, requestId: request.id } })
      return sendApiError(error, request, reply)
    }
    return reply.send(error)
  })
  const inventoryRepository = new SqliteInventoryRepository(options.database.connection)

  app.addHook('onSend', async (request, reply, payload) => {
    reply.headers({
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'cache-control': request.url.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-store',
    })
    return payload
  })

  app.get('/health', async (_request, reply) => {
    try {
      options.database.connection.prepare('SELECT 1').get()
      return reply.send({
        status: 'ok',
        applicationVersion,
        databaseSchemaVersion: options.database.schemaVersion(),
        datastoreAuthority: 'sqlite',
      })
    } catch {
      return reply.code(503).send({
        status: 'unavailable',
        applicationVersion,
        databaseSchemaVersion: null,
        datastoreAuthority: 'sqlite',
      })
    }
  })
  app.get('/api/v1/meta', async () => ({
    application: 'stackmap',
    datastoreAuthority: 'sqlite',
    installationId: options.database.installationId(),
    schemaVersion: options.database.schemaVersion(),
    inventoryRevision: inventoryRepository.inventoryRevision(),
  }))
  registerInventoryApi(app, inventoryRepository)
  registerBackupApi(app, inventoryRepository, options.database.installationId)
  const portainerClient = options.portainerUrl ? new PortainerClient(options.portainerUrl, options.portainerFetcher) : undefined
  registerPortainerApi(app, portainerClient
    ? new PortainerPreviewService(portainerClient, () => inventoryRepository.inventorySnapshot(), Date.now, undefined, options.portainerUrl, inventoryRepository)
    : undefined)
  const portainerSync = portainerClient && options.portainerToken && options.portainerSyncEnabled
    ? new PortainerSyncService(portainerClient, options.portainerToken, inventoryRepository, options.portainerUrl!, { intervalMs: options.portainerSyncIntervalMs })
    : undefined
  registerPortainerSyncApi(app, portainerSync)
  if (portainerSync) {
    portainerSync.start()
    app.addHook('onClose', async () => portainerSync.stop())
  }
  registerCloudflareApi(app, inventoryRepository)
  registerComposeApi(app, new ComposePreviewService(() => inventoryRepository.inventorySnapshot(), inventoryRepository))
  const dockerTargets = options.dockerTargets ?? []
  const dockerDiscovery = dockerTargets.length
    ? new DockerDiscoveryService(dockerTargets, () => inventoryRepository.inventorySnapshot(), inventoryRepository, options.dockerFetcher)
    : undefined
  const dockerSyncs = dockerTargets.length && options.dockerSyncEnabled
    ? dockerTargets.map((target) => ({
      target,
      service: new DockerSyncService(
        target,
        new DockerEngineClient(target, options.dockerFetcher),
        inventoryRepository,
        { intervalMs: options.dockerSyncIntervalMs },
      ),
    }))
    : []
  registerDockerApi(app, dockerDiscovery, dockerSyncs)
  if (dockerSyncs.length) {
    for (const { service } of dockerSyncs) service.start()
    app.addHook('onClose', async () => { for (const { service } of dockerSyncs) service.stop() })
  }

  const staticAvailable = fs.existsSync(path.join(options.staticRoot, 'index.html'))
  if (staticAvailable) {
    await app.register(fastifyStatic, { root: options.staticRoot, wildcard: false })
  }

  app.setNotFoundHandler(async (request, reply) => {
    if (isApiRequest(request.url)) {
      return reply.code(404).send({
        error: {
          code: 'API_ROUTE_NOT_FOUND',
          message: 'The requested API route was not found.',
          requestId: request.id,
        },
      })
    }
    if (staticAvailable && request.method === 'GET') return reply.sendFile('index.html')
    return reply.code(404).send({ message: 'Route not found' })
  })

  app.addHook('onClose', async () => options.database.checkpointAndClose())
  return app
}
