// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import type { ComposePreview, ComposeServiceCandidate } from './compose.js'
import { openDatabase } from './database.js'

const apps: Awaited<ReturnType<typeof buildApp>>[] = []
afterEach(async () => { for (const app of apps.splice(0)) await app.close() })

async function fixture() {
  const app = await buildApp({ database: openDatabase(':memory:'), staticRoot: 'missing' })
  apps.push(app)
  return app
}

const compose = (body = '  app:\n    image: example/app:1\n    ports:\n      - "8080:80"\n') => `services:\n${body}`

function hostPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: 'host-1',
    name: 'NAS',
    type: 'nas',
    ipAddress: '192.0.2.10',
    operatingSystem: 'Linux',
    notes: '',
    createdAt: '2026-12-11T12:00:00.000Z',
    updatedAt: '2026-12-11T12:00:00.000Z',
    ...overrides,
  }
}

function servicePayload(overrides: Record<string, unknown> = {}) {
  return {
    id: 'existing-1',
    name: 'Existing service',
    containerName: 'taken',
    dockerImage: 'example/existing:1',
    description: '',
    applicationUrl: '',
    status: 'active',
    internalUrl: '',
    ports: [],
    paths: [],
    network: '',
    exposure: 'local',
    dependencyIds: [],
    notes: '',
    createdAt: '2026-12-11T12:00:00.000Z',
    updatedAt: '2026-12-11T12:00:00.000Z',
    ...overrides,
  }
}

async function confirm(
  app: Awaited<ReturnType<typeof fixture>>,
  preview: ComposePreview,
  selected: ComposeServiceCandidate[] = preview.services,
  overrides: Record<string, unknown> = {},
) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/compose/imports',
    payload: {
      previewToken: preview.previewToken,
      expectedInventoryRevision: preview.expectedInventoryRevision,
      selectedServices: selected,
      acknowledged: true,
      ...overrides,
    },
  })
}

describe('Compose discovery API', () => {
  it('reports availability and rejects malformed preview requests', async () => {
    const app = await fixture()

    expect((await app.inject('/api/v1/compose/status')).json()).toEqual({ data: { enabled: true } })
    expect((await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: {} })).json().error).toMatchObject({ code: 'COMPOSE_YAML_REQUIRED' })
    expect((await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: '   ' } })).json().error).toMatchObject({ code: 'COMPOSE_YAML_REQUIRED' })
    expect((await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: 'services: [' } })).json().error).toMatchObject({ code: 'COMPOSE_YAML_INVALID' })
    expect((await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: 'services: {}' } })).json().error).toMatchObject({ code: 'COMPOSE_YAML_EMPTY' })
    expect((await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: compose(), extra: true } })).json().error).toMatchObject({ code: 'COMPOSE_REQUEST_INVALID' })
    expect((await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: compose(), hostId: 7 } })).json().error).toMatchObject({ code: 'COMPOSE_HOST_INVALID' })
    expect((await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: compose(), hostId: 'missing' } })).json().error).toMatchObject({ code: 'COMPOSE_SELECTION_INVALID' })
    expect((await app.inject('/api/v1/services')).json().data).toEqual([])
  })

  it('previews against an existing host, rejects tampering, and imports exactly the reviewed selection once', async () => {
    const app = await fixture()
    expect((await app.inject({ method: 'POST', url: '/api/v1/hosts', payload: hostPayload() })).statusCode).toBe(201)

    const previewResponse = await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: compose(), hostId: 'host-1' } })
    expect(previewResponse.statusCode).toBe(200)
    const preview = previewResponse.json().data
    expect(preview).toMatchObject({ expectedInventoryRevision: 1, existingHosts: [{ id: 'host-1', name: 'NAS', ipAddress: '192.0.2.10' }] })
    expect(preview.services).toHaveLength(1)
    expect(preview.services[0]).toMatchObject({ sourceService: 'app', containerName: 'app', hostId: 'host-1', alreadyExists: false })
    expect((await app.inject('/api/v1/services')).json().data).toEqual([])

    const [candidate] = preview.services
    const selected = [{ ...candidate, status: 'planned', ports: [], paths: [] }]
    const tampered = await confirm(app, preview, [{ ...selected[0], containerName: 'tampered' }])
    expect(tampered.statusCode).toBe(400)
    expect(tampered.json().error).toMatchObject({ code: 'COMPOSE_CONFIRMATION_INVALID' })
    expect((await app.inject('/api/v1/services')).json().data).toEqual([])

    for (const overrides of [{ acknowledged: false }, { expectedInventoryRevision: -1 }, { selectedServices: 'nope' }, { extra: true }]) {
      const response = await confirm(app, preview, selected, overrides)
      expect(response.statusCode).toBe(400)
      expect((await app.inject('/api/v1/services')).json().data).toEqual([])
    }

    const imported = await confirm(app, preview, selected)
    expect(imported.statusCode).toBe(200)
    expect(imported.json().data).toEqual({ inventoryRevision: 2, serviceIds: [candidate.id] })
    expect((await app.inject('/api/v1/services')).json().data).toEqual([
      expect.objectContaining({ id: candidate.id, status: 'planned', hostId: 'host-1', ports: [], paths: [] }),
    ])

    const repeated = await confirm(app, preview, selected)
    expect(repeated.statusCode).toBe(409)
    expect(repeated.json().error).toMatchObject({ code: 'COMPOSE_PREVIEW_INVALID' })
  })

  it('maps stale inventory and existing container names to conflicts', async () => {
    const app = await fixture()
    const stale = (await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: compose() } })).json().data
    expect((await app.inject({ method: 'POST', url: '/api/v1/hosts', payload: hostPayload() })).statusCode).toBe(201)

    const staleImport = await confirm(app, stale)
    expect(staleImport.statusCode).toBe(409)
    expect(staleImport.json().error).toMatchObject({ code: 'COMPOSE_PREVIEW_STALE' })

    expect((await app.inject({ method: 'POST', url: '/api/v1/services', payload: servicePayload({ containerName: 'app' }) })).statusCode).toBe(201)
    const duplicate = (await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: compose() } })).json().data
    expect(duplicate.services[0]).toMatchObject({ alreadyExists: true })
    expect(duplicate.services[0].conflicts).toContainEqual(expect.objectContaining({ code: 'CONTAINER_NAME_DUPLICATE', blocking: true }))

    const duplicateImport = await confirm(app, duplicate)
    expect(duplicateImport.statusCode).toBe(409)
    expect(duplicateImport.json().error).toMatchObject({ code: 'COMPOSE_ALREADY_EXISTS' })
  })

  it('returns 503 when concurrent previews reach capacity and recovers after a cancel', async () => {
    const app = await fixture()
    const tokens: string[] = []
    for (let index = 0; index < 8; index += 1) {
      const response = await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: compose() } })
      expect(response.statusCode).toBe(200)
      tokens.push(response.json().data.previewToken)
    }

    const limited = await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: compose() } })
    expect(limited.statusCode).toBe(503)
    expect(limited.json().error).toMatchObject({ code: 'COMPOSE_CAPACITY' })

    expect((await app.inject({ method: 'DELETE', url: `/api/v1/compose/previews/${encodeURIComponent(tokens[0])}` })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: compose() } })).statusCode).toBe(200)
  })

  it('cancels previews explicitly and rejects unknown tokens', async () => {
    const app = await fixture()
    const preview = (await app.inject({ method: 'POST', url: '/api/v1/compose/previews', payload: { yaml: compose() } })).json().data

    expect((await app.inject({ method: 'DELETE', url: `/api/v1/compose/previews/${encodeURIComponent(preview.previewToken)}` })).json()).toEqual({ data: null })
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/compose/previews/unknown' })).json()).toEqual({ data: null })

    const response = await confirm(app, preview)
    expect(response.statusCode).toBe(409)
    expect(response.json().error).toMatchObject({ code: 'COMPOSE_PREVIEW_INVALID' })
  })
})
