// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, type StackMapDatabase } from './database.js'
import { ComposeError, ComposePreviewService, parseComposeInventory } from './compose.js'
import { SqliteInventoryRepository, type InventorySnapshot } from './repository.js'
import type { NewInventoryHost, NewInventoryService } from './inventory.js'

const timestamp = '2026-12-11T12:00:00.000Z'
const databases: StackMapDatabase[] = []

afterEach(() => {
  for (const database of databases.splice(0)) database.checkpointAndClose()
})

function fixture(options: { now?: () => number; ttlMs?: number } = {}) {
  const database = openDatabase(':memory:')
  databases.push(database)
  const repository = new SqliteInventoryRepository(database.connection)
  const snapshot = (): InventorySnapshot => repository.inventorySnapshot()
  const service = new ComposePreviewService(snapshot, repository, options.now ?? Date.now, options.ttlMs)
  return { database, repository, service }
}

function host(overrides: Partial<NewInventoryHost> = {}): NewInventoryHost {
  return {
    id: 'host-1',
    name: 'NAS',
    type: 'nas',
    ipAddress: '192.0.2.10',
    operatingSystem: 'Linux',
    notes: '',
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  }
}

function serviceInput(overrides: Partial<NewInventoryService> = {}): NewInventoryService {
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
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  }
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    return error instanceof ComposeError ? error.code : error instanceof Error ? error.message : undefined
  }
  return undefined
}

describe('parseComposeInventory', () => {
  it('maps allowlisted fields, ports, bind mounts, networks, and inferred purposes', () => {
    const services = parseComposeInventory(`
services:
  jellyfin:
    image: jellyfin/jellyfin:10.9
    container_name: jellyfin
    ports:
      - "8096:8096"
      - "127.0.0.1:8920:8920/tcp"
    volumes:
      - /srv/jellyfin/config:/config
      - /srv/media:/media/movies:ro
      - cache:/cache
    networks:
      - frontend
    environment:
      PUID: "1000"
      SECRET_TOKEN: super-secret
    labels:
      password: super-secret
    command: ["--secret"]
    secrets:
      - db_password
    configs:
      - app_config
    env_file:
      - .env
    entrypoint: /bin/sh
`)

    expect(services).toHaveLength(1)
    const [candidate] = services
    expect(candidate).toMatchObject({
      sourceService: 'jellyfin',
      name: 'jellyfin',
      containerName: 'jellyfin',
      dockerImage: 'jellyfin/jellyfin:10.9',
      status: 'planned',
      network: 'frontend',
      networkOptions: ['frontend'],
      exposure: 'unknown',
      alreadyExists: false,
      conflicts: [],
    })
    expect(candidate.ports).toEqual([
      expect.objectContaining({ hostPort: 8096, containerPort: 8096, protocol: 'tcp' }),
      expect.objectContaining({ hostPort: 8920, containerPort: 8920, protocol: 'tcp' }),
    ])
    expect(candidate.paths).toEqual([
      expect.objectContaining({ hostPath: '/srv/jellyfin/config', containerPath: '/config', purpose: 'Configuration', readOnly: false }),
      expect.objectContaining({ hostPath: '/srv/media', containerPath: '/media/movies', purpose: 'Media library', readOnly: true }),
    ])
    expect(candidate.warnings.map(({ code }) => code)).toEqual(['SECRETS_IGNORED', 'VOLUME_SKIPPED'])
    expect(JSON.stringify(services)).not.toContain('super-secret')
    expect(JSON.stringify(services)).not.toContain('1000')
    expect(JSON.stringify(services)).not.toContain('db_password')
    expect(JSON.stringify(services)).not.toContain('app_config')
  })

  it('supports long syntax ports, unpublished ports, long bind mounts, and network mappings', () => {
    const [candidate] = parseComposeInventory(`
services:
  web:
    image: nginx:1
    ports:
      - target: 80
        published: "8080"
        protocol: udp
      - "443"
    volumes:
      - type: bind
        source: /srv/web
        target: /config
        read_only: true
      - type: volume
        source: data
        target: /var/lib/web
    networks:
      default:
        aliases: [web]
      backend: {}
`)

    expect(candidate.ports).toEqual([
      expect.objectContaining({ hostPort: 8080, containerPort: 80, protocol: 'udp' }),
      expect.objectContaining({ containerPort: 443, protocol: 'tcp' }),
    ])
    expect(candidate.ports[1].hostPort).toBeUndefined()
    expect(candidate.paths).toEqual([
      expect.objectContaining({ hostPath: '/srv/web', containerPath: '/config', purpose: 'Configuration', readOnly: true }),
    ])
    expect(candidate.warnings.map(({ code }) => code)).toContain('VOLUME_SKIPPED')
    expect(candidate.networkOptions).toEqual(['backend', 'default'])
    expect(candidate.network).toBe('')
    expect(candidate.conflicts).toContainEqual(expect.objectContaining({ code: 'NETWORK_SELECTION_REQUIRED', blocking: true }))
  })

  it('skips interpolation, invalid ports, ranges, and unsupported protocols with warnings', () => {
    const [candidate] = parseComposeInventory(`
services:
  app:
    image: example/app:1
    ports:
      - "\${APP_PORT}:80"
      - "99999:80"
      - "8000-8005:80"
      - "8080:80/sctp"
      - "[::1]:9090:90"
    volumes:
      - "\${DATA_DIR}:/data"
      - ./relative:/relative
      - ~/home:/home
`)

    expect(candidate.ports).toEqual([
      expect.objectContaining({ hostPort: 8080, containerPort: 80, protocol: 'unknown' }),
      expect.objectContaining({ hostPort: 9090, containerPort: 90, protocol: 'tcp' }),
    ])
    expect(candidate.paths.map(({ hostPath }) => hostPath)).toEqual(['./relative', '~/home'])
    expect(candidate.warnings.map(({ code }) => code)).toEqual(expect.arrayContaining([
      'PORT_INTERPOLATION_SKIPPED',
      'PORT_SKIPPED',
      'PORT_RANGE_SKIPPED',
      'PROTOCOL_UNSUPPORTED',
      'VOLUME_SKIPPED',
    ]))
    expect(JSON.stringify(candidate.ports)).not.toContain('APP_PORT')
    expect(JSON.stringify(candidate.paths)).not.toContain('DATA_DIR')
  })

  it('distinguishes a missing image from a build-only service', () => {
    const [missing] = parseComposeInventory('services:\n  app:\n    ports: []\n')
    expect(missing.conflicts).toContainEqual(expect.objectContaining({ code: 'IMAGE_MISSING', blocking: true }))

    const [buildOnly] = parseComposeInventory('services:\n  app:\n    build: .\n')
    expect(buildOnly.dockerImage).toBe('')
    expect(buildOnly.conflicts).toEqual([])
    expect(buildOnly.warnings).toContainEqual(expect.objectContaining({ code: 'BUILD_ONLY' }))
  })

  it('flags duplicate container names across the same file as blocking', () => {
    const { service: previewService } = fixture()
    const services = previewService.preview(`
services:
  first:
    image: example/app:1
    container_name: shared
  second:
    image: example/app:2
    container_name: shared
`).services

    expect(services).toHaveLength(2)
    for (const candidate of services) {
      expect(candidate.conflicts).toContainEqual(expect.objectContaining({ code: 'DISCOVERED_CONTAINER_NAME_DUPLICATE', blocking: true }))
    }
  })

  it('bounds projected data from oversized values and aliased repetition', () => {
    expect(codeOf(() => parseComposeInventory(`services:\n  app:\n    image: ${'x'.repeat(4097)}`))).toBe('COMPOSE_YAML_TOO_LARGE')

    const longHost = `/${'h'.repeat(4000)}`
    const longContainer = `/${'c'.repeat(4000)}`
    const mounts = Array.from({ length: 40 }, (_, index) => `      - ${longHost}${index}:${longContainer}${index}`).join('\n')
    const aliased = Array.from({ length: 30 }, (_, index) => `  s${index}:\n    image: example/app:1\n    volumes: *shared`).join('\n')
    const amplified = `services:\n  seed:\n    image: example/seed:1\n    volumes: &shared\n${mounts}\n${aliased}`
    expect(Buffer.byteLength(amplified)).toBeLessThan(512 * 1024)
    expect(codeOf(() => parseComposeInventory(amplified))).toBe('COMPOSE_YAML_TOO_LARGE')
  })

  it('rejects unsafe, malformed, or oversized YAML with stable codes', () => {
    expect(codeOf(() => parseComposeInventory('   '))).toBe('COMPOSE_YAML_REQUIRED')
    expect(codeOf(() => parseComposeInventory('services: ['))).toBe('COMPOSE_YAML_INVALID')
    expect(codeOf(() => parseComposeInventory('version: "3"'))).toBe('COMPOSE_YAML_INVALID')
    expect(codeOf(() => parseComposeInventory('services: {}'))).toBe('COMPOSE_YAML_EMPTY')
    expect(codeOf(() => parseComposeInventory('services:\n  app: []'))).toBe('COMPOSE_YAML_INVALID')
    expect(codeOf(() => parseComposeInventory('services:\n  "bad name":\n    image: app'))).toBe('COMPOSE_YAML_INVALID')
    expect(codeOf(() => parseComposeInventory('services:\n  app:\n    image: one\n    image: two'))).toBe('COMPOSE_YAML_INVALID')
    expect(codeOf(() => parseComposeInventory('services:\n  app: !Ref other'))).toBe('COMPOSE_YAML_INVALID')
    expect(codeOf(() => parseComposeInventory(`services:\n  app:\n    image: ${'x'.repeat(512 * 1024)}`))).toBe('COMPOSE_YAML_TOO_LARGE')

    const many = Array.from({ length: 201 }, (_, index) => `  service-${index}:\n    image: app`).join('\n')
    expect(codeOf(() => parseComposeInventory(`services:\n${many}`))).toBe('COMPOSE_YAML_TOO_LARGE')
  })
})

describe('ComposePreviewService', () => {
  it('annotates inventory duplicates, port overlaps, and existing hosts while leaving data unchanged', () => {
    const { repository, service } = fixture()
    const existingHost = repository.createHost(host())
    repository.createService(serviceInput({ hostId: existingHost.id, ports: [{ id: 'port-1', hostPort: 8080, containerPort: 80, protocol: 'tcp', description: '' }] }))
    const before = repository.inventorySnapshot()

    const preview = service.preview(`
services:
  duplicate:
    image: example/app:1
    container_name: taken
  contender:
    image: example/app:2
    ports:
      - "8080:80"
`, existingHost.id)

    expect(preview.expectedInventoryRevision).toBe(before.revision)
    expect(preview.existingHosts).toEqual([expect.objectContaining({ id: existingHost.id, name: 'NAS' })])
    const duplicate = preview.services.find(({ sourceService }) => sourceService === 'duplicate')
    const contender = preview.services.find(({ sourceService }) => sourceService === 'contender')
    expect(duplicate).toMatchObject({ hostId: existingHost.id, alreadyExists: true })
    expect(duplicate?.conflicts).toContainEqual(expect.objectContaining({ code: 'CONTAINER_NAME_DUPLICATE', blocking: true }))
    expect(contender?.conflicts).toContainEqual(expect.objectContaining({ code: 'HOST_PORT_CONFLICT', blocking: false }))
    expect(repository.inventorySnapshot()).toEqual(before)
  })

  it('confirms only the reviewed selection and persists allowed edits without updating existing data', () => {
    const { repository, service } = fixture()
    const existingHost = repository.createHost(host())
    const existing = repository.createService(serviceInput({ hostId: existingHost.id }))

    const preview = service.preview(`
services:
  app:
    image: example/app:1
    container_name: app-one
    ports:
      - "8080:80"
    volumes:
      - /srv/app/config:/config
`, existingHost.id)
    const [candidate] = preview.services
    const selected = [{
      ...candidate,
      status: 'planned' as const,
      network: '',
      ports: [],
      paths: candidate.paths.map((path) => ({ ...path, purpose: 'Secrets and settings' })),
    }]

    const result = service.confirm(preview.previewToken, preview.expectedInventoryRevision, selected)

    expect(result.inventoryRevision).toBe(preview.expectedInventoryRevision + 1)
    expect(result.serviceIds).toEqual([candidate.id])
    const stored = repository.getService(candidate.id)
    expect(stored).toMatchObject({ status: 'planned', hostId: existingHost.id, containerName: 'app-one', ports: [] })
    expect(stored?.paths).toEqual([expect.objectContaining({ containerPath: '/config', purpose: 'Secrets and settings' })])
    expect(repository.getService(existing.id)).toEqual(existing)
    expect(codeOf(() => service.confirm(preview.previewToken, result.inventoryRevision, selected))).toBe('COMPOSE_PREVIEW_INVALID')
  })

  it('rejects tampering with immutable fields, ports, paths, hosts, networks, or duplicates', () => {
    const { repository, service } = fixture()
    const existingHost = repository.createHost(host())
    const preview = service.preview(`
services:
  app:
    image: example/app:1
    container_name: app-one
    ports:
      - "8080:80"
    volumes:
      - /srv/app/config:/config
    networks:
      - frontend
      - backend
`, existingHost.id)
    const [candidate] = preview.services
    const selected = [{ ...candidate, network: 'frontend' }]
    const before = repository.inventorySnapshot()

    const tampered = [
      [{ ...selected[0], dockerImage: 'tampered:1' }],
      [{ ...selected[0], containerName: 'tampered' }],
      [{ ...selected[0], status: 'unknown' }],
      [{ ...selected[0], hostId: 'unknown-host' }],
      [{ ...selected[0], network: 'unoffered' }],
      [{ ...selected[0], ports: [{ ...candidate.ports[0], hostPort: 9090 }] }],
      [{ ...selected[0], ports: [...candidate.ports, { ...candidate.ports[0], id: 'unoffered' }] }],
      [{ ...selected[0], paths: [{ ...candidate.paths[0], hostPath: '/tampered' }] }],
      [{ ...selected[0], paths: [{ ...candidate.paths[0], containerPath: '/tampered' }] }],
      [{ ...selected[0], paths: [{ ...candidate.paths[0], readOnly: true }] }],
      [{ ...selected[0], paths: [...candidate.paths, { ...candidate.paths[0], id: 'unoffered' }] }],
      [{ ...selected[0], unknown: true }],
      [selected[0], selected[0]],
      [],
    ]

    for (const value of tampered) {
      expect(codeOf(() => service.confirm(preview.previewToken, preview.expectedInventoryRevision, value))).toBe('COMPOSE_CONFIRMATION_INVALID')
      expect(repository.inventorySnapshot()).toEqual(before)
    }

    const missingNetwork = [{ ...selected[0], network: '' }]
    expect(codeOf(() => service.confirm(preview.previewToken, preview.expectedInventoryRevision, missingNetwork))).toBe('COMPOSE_CONFIRMATION_INVALID')

    const missingImage = parseComposeInventory('services:\n  missing:\n    ports: []')[0]
    const imagePreview = service.preview('services:\n  missing:\n    ports: []')
    expect(codeOf(() => service.confirm(imagePreview.previewToken, imagePreview.expectedInventoryRevision, [imagePreview.services[0]]))).toBe('COMPOSE_CONFIRMATION_INVALID')
    expect(missingImage.conflicts).toContainEqual(expect.objectContaining({ code: 'IMAGE_MISSING', blocking: true }))
    expect(repository.inventorySnapshot()).toEqual(before)
  })

  it('detects stale inventory revisions, duplicate names, and expired previews', () => {
    const { repository, service } = fixture()
    const preview = service.preview('services:\n  app:\n    image: example/app:1\n')
    repository.createHost(host())
    expect(codeOf(() => service.confirm(preview.previewToken, preview.expectedInventoryRevision, preview.services))).toBe('COMPOSE_PREVIEW_STALE')
    expect(codeOf(() => service.confirm(preview.previewToken, preview.expectedInventoryRevision, preview.services))).toBe('COMPOSE_PREVIEW_INVALID')

    const duplicatePreview = service.preview('services:\n  app:\n    image: example/app:1\n    container_name: taken\n')
    repository.createService(serviceInput({ hostId: undefined }))
    expect(codeOf(() => service.confirm(duplicatePreview.previewToken, duplicatePreview.expectedInventoryRevision, duplicatePreview.services))).toBe('COMPOSE_PREVIEW_STALE')

    let now = 1_000
    const expiring = fixture({ now: () => now, ttlMs: 100 })
    const expiringPreview = expiring.service.preview('services:\n  app:\n    image: example/app:1\n')
    now += 100
    expect(codeOf(() => expiring.service.confirm(expiringPreview.previewToken, expiringPreview.expectedInventoryRevision, expiringPreview.services))).toBe('COMPOSE_PREVIEW_INVALID')
  })

  it('cancels previews and rejects unknown or mismatched revisions', () => {
    const { repository, service } = fixture()
    const preview = service.preview('services:\n  app:\n    image: example/app:1\n')
    service.cancelPreview(preview.previewToken)
    expect(codeOf(() => service.confirm(preview.previewToken, preview.expectedInventoryRevision, preview.services))).toBe('COMPOSE_PREVIEW_INVALID')

    const next = service.preview('services:\n  app:\n    image: example/app:1\n')
    expect(codeOf(() => service.confirm(next.previewToken, next.expectedInventoryRevision + 1, next.services))).toBe('COMPOSE_PREVIEW_INVALID')
    expect(repository.listServices()).toEqual([])
  })

  it('caps concurrent previews and frees capacity on cancel or expiry', () => {
    let now = 1_000
    const { service } = fixture({ now: () => now, ttlMs: 100 })
    const document = 'services:\n  app:\n    image: example/app:1\n'
    const active = Array.from({ length: 8 }, () => service.preview(document))

    expect(codeOf(() => service.preview(document))).toBe('COMPOSE_CAPACITY')

    service.cancelPreview(active[0].previewToken)
    expect(() => service.preview(document)).not.toThrow()
    expect(codeOf(() => service.preview(document))).toBe('COMPOSE_CAPACITY')

    now += 100
    expect(() => service.preview(document)).not.toThrow()
  })

  it('rejects unknown target hosts before parsing the file', () => {
    const { service } = fixture()
    expect(codeOf(() => service.preview('services:\n  app:\n    image: example/app:1\n', 'missing-host'))).toBe('COMPOSE_SELECTION_INVALID')
  })
})

describe('importCompose', () => {
  it('is create-only, duplicate-safe, and revision-guarded', () => {
    const { repository } = fixture()
    const existing = repository.createService(serviceInput())
    const revision = repository.inventoryRevision()

    expect(() => repository.importCompose({
      expectedRevision: revision,
      services: [serviceInput({ id: 'new-1', name: 'New one', containerName: 'taken' })],
    })).toThrowError(expect.objectContaining({ code: 'COMPOSE_ALREADY_EXISTS' }))

    expect(() => repository.importCompose({
      expectedRevision: revision + 1,
      services: [serviceInput({ id: 'new-2', name: 'New two', containerName: 'fresh' })],
    })).toThrowError(expect.objectContaining({ code: 'COMPOSE_PREVIEW_STALE' }))

    expect(() => repository.importCompose({
      expectedRevision: revision,
      services: [
        serviceInput({ id: 'new-3', name: 'New three', containerName: 'fresh' }),
        serviceInput({ id: 'new-4', name: 'New four', containerName: 'fresh' }),
      ],
    })).toThrowError(expect.objectContaining({ code: 'COMPOSE_ALREADY_EXISTS' }))

    const result = repository.importCompose({
      expectedRevision: revision,
      services: [serviceInput({ id: 'new-5', name: 'New five', containerName: 'fresh' })],
    })
    expect(result.inventoryRevision).toBe(revision + 1)
    expect(repository.getService('new-5')).toMatchObject({ containerName: 'fresh' })
    expect(repository.getService(existing.id)).toEqual(existing)
  })
})
