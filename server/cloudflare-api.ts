import type { FastifyInstance } from 'fastify'
import {
  CloudflarePreviewInvalidError,
  CloudflarePreviewStore,
  CloudflareSnapshotStaleError,
  CloudflareSnapshotValidationError,
  type CloudflarePreviewStoreOptions,
} from './cloudflare-snapshot.js'
import type { SqliteInventoryRepository } from './repository.js'

export function registerCloudflareApi(
  app: FastifyInstance,
  repository: SqliteInventoryRepository,
  options?: CloudflarePreviewStoreOptions,
): void {
  const previews = new CloudflarePreviewStore(options)

  app.post('/api/v1/cloudflare/snapshot/preview', { bodyLimit: 1024 * 1024 }, async (request) => {
    const body = exact(request.body, ['snapshot'])
    return { data: previews.preview(body.snapshot, repository.inventorySnapshot()) }
  })

  app.post('/api/v1/cloudflare/snapshot/apply', async (request) => {
    const body = exact(request.body, ['previewToken', 'expectedInventoryRevision'])
    if (typeof body.previewToken !== 'string' || !body.previewToken.trim()) {
      throw new CloudflarePreviewInvalidError('The preview is invalid or expired.')
    }
    if (!Number.isSafeInteger(body.expectedInventoryRevision) || Number(body.expectedInventoryRevision) < 0) {
      throw new CloudflarePreviewInvalidError('The preview does not match the inventory revision.')
    }
    return { data: previews.apply(body.previewToken, Number(body.expectedInventoryRevision), repository) }
  })
}

export function cloudflareApiError(error: unknown): { status: number; code: string; message: string } | undefined {
  if (error instanceof CloudflareSnapshotValidationError) {
    return { status: 400, code: 'CLOUDFLARE_SNAPSHOT_INVALID', message: 'The Cloudflare route snapshot is invalid.' }
  }
  if (error instanceof CloudflareSnapshotStaleError) {
    return { status: 409, code: 'CLOUDFLARE_SNAPSHOT_STALE', message: 'The snapshot is stale. Capture a fresh verified snapshot.' }
  }
  if (error instanceof CloudflarePreviewInvalidError) {
    return { status: 409, code: 'CLOUDFLARE_PREVIEW_INVALID', message: 'The preview is invalid, expired, or does not match the current inventory.' }
  }
  return undefined
}

function exact(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CloudflareSnapshotValidationError('The request is invalid.')
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== keys.length || Object.keys(record).some((key) => !keys.includes(key))) {
    throw new CloudflareSnapshotValidationError('The request is invalid.')
  }
  return record
}
