import type { FastifyInstance } from 'fastify'
import { ComposeError, ComposePreviewService } from './compose.js'

export function registerComposeApi(app: FastifyInstance, service: ComposePreviewService) {
  app.get('/api/v1/compose/status', async () => ({ data: { enabled: true } }))
  app.post('/api/v1/compose/previews', { bodyLimit: 1024 * 1024 }, async (request) => {
    const body = exactOptional(request.body, ['yaml', 'hostId'])
    if (typeof body.yaml !== 'string' || !body.yaml.trim()) {
      throw new ComposeError('COMPOSE_YAML_REQUIRED', 'Paste or upload a Compose YAML file.')
    }
    if (body.hostId !== undefined && (typeof body.hostId !== 'string' || body.hostId.length > 255)) {
      throw new ComposeError('COMPOSE_HOST_INVALID', 'Select an existing target host.')
    }
    return { data: service.preview(body.yaml, body.hostId as string | undefined) }
  })
  app.post('/api/v1/compose/imports', { bodyLimit: 10 * 1024 * 1024 }, async (request) => {
    const body = exact(request.body, ['previewToken', 'expectedInventoryRevision', 'selectedServices', 'acknowledged'])
    if (
      typeof body.previewToken !== 'string' ||
      !Number.isSafeInteger(body.expectedInventoryRevision) ||
      Number(body.expectedInventoryRevision) < 0 ||
      !Array.isArray(body.selectedServices) ||
      body.acknowledged !== true
    ) {
      throw new ComposeError('COMPOSE_CONFIRMATION_INVALID', 'The Compose confirmation is invalid.')
    }
    return { data: service.confirm(body.previewToken, Number(body.expectedInventoryRevision), body.selectedServices) }
  })
  app.delete('/api/v1/compose/previews/:token', async (request) => {
    service.cancelPreview((request.params as { token: string }).token)
    return { data: null }
  })
  app.addHook('onClose', async () => service.clear())
}

export function composeApiError(error: unknown) {
  if (!(error instanceof ComposeError)) return undefined
  const status = error.code === 'COMPOSE_CAPACITY' ? 503
    : error.code === 'COMPOSE_PREVIEW_INVALID' || error.code === 'COMPOSE_PREVIEW_STALE' || error.code === 'COMPOSE_ALREADY_EXISTS' ? 409
      : error.code.includes('INVALID') || error.code.includes('REQUIRED') || error.code.includes('EMPTY') || error.code.includes('TOO_LARGE') ? 400
        : 502
  return { status, code: error.code, message: error.message }
}

function exact(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ComposeError('COMPOSE_REQUEST_INVALID', 'The Compose request is invalid.')
  }
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== keys.length || Object.keys(record).some((key) => !keys.includes(key))) {
    throw new ComposeError('COMPOSE_REQUEST_INVALID', 'The Compose request is invalid.')
  }
  return record
}

function exactOptional(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ComposeError('COMPOSE_REQUEST_INVALID', 'The Compose request is invalid.')
  }
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => !keys.includes(key))) {
    throw new ComposeError('COMPOSE_REQUEST_INVALID', 'The Compose request is invalid.')
  }
  return record
}
