import { describe, expect, it } from 'vitest'
import type { Service } from '../domain/types'
import type { ComposePreview, ComposeServiceCandidate } from './composeImport'
import { recomputeComposeConflicts } from './composePreview'

const timestamp = '2026-12-11T00:00:00.000Z'

const candidate = (overrides: Partial<ComposeServiceCandidate> = {}): ComposeServiceCandidate => ({
  sourceService: 'app', networkOptions: [], warnings: [], conflicts: [], alreadyExists: false,
  id: 'candidate', name: 'app', containerName: 'app', dockerImage: 'example/app:1', description: '',
  applicationUrl: '', status: 'active', hostId: '', internalUrl: '',
  ports: [{ id: 'candidate-port', hostPort: 8080, containerPort: 80, protocol: 'tcp', description: '' }],
  paths: [], network: '', exposure: 'unknown', dependencyIds: [], notes: '', createdAt: timestamp, updatedAt: timestamp,
  ...overrides,
})

const existing = (hostId: string, overrides: Partial<Service> = {}): Service => ({
  id: `existing-${hostId}`, name: `Existing ${hostId}`, containerName: 'app', dockerImage: '', description: '',
  applicationUrl: '', status: 'active', hostId, internalUrl: '',
  ports: [{ id: `port-${hostId}`, hostPort: 8080, containerPort: 80, protocol: 'tcp', description: '' }],
  paths: [], network: '', exposure: 'unknown', dependencyIds: [], notes: '', createdAt: timestamp, updatedAt: timestamp,
  ...overrides,
})

const preview = (services = [candidate()]): ComposePreview => ({
  previewToken: 'preview', expectedInventoryRevision: 1, existingHosts: [], services,
})

describe('Compose preview conflict recomputation', () => {
  it('reports inventory conflicts only on the selected host', () => {
    const withoutHost = recomputeComposeConflicts(preview([candidate({ hostId: '' })]), [existing('host-one')], ['candidate'])
    expect(withoutHost.services[0].alreadyExists).toBe(true)
    expect(withoutHost.services[0].conflicts.map(({ code }) => code)).toEqual(['CONTAINER_NAME_DUPLICATE', 'HOST_PORT_CONFLICT'])

    const otherHost = recomputeComposeConflicts(preview([candidate({ hostId: 'host-two' })]), [existing('host-one')], ['candidate'])
    expect(otherHost.services[0].alreadyExists).toBe(false)
    expect(otherHost.services[0].conflicts).toEqual([])
  })

  it('flags duplicate container names between candidates regardless of selection', () => {
    const first = candidate({ id: 'first', sourceService: 'first', containerName: 'shared' })
    const second = candidate({ id: 'second', sourceService: 'second', containerName: 'shared', hostId: 'other' })
    const result = recomputeComposeConflicts(preview([first, second]), [], ['first'])

    expect(result.services.every(({ conflicts }) => conflicts.some(({ code }) => code === 'DISCOVERED_CONTAINER_NAME_DUPLICATE'))).toBe(true)
  })

  it('requires a network only for selected candidates that offer several', () => {
    const unchosen = candidate({ networkOptions: ['one', 'two'] })
    expect(recomputeComposeConflicts(preview([unchosen]), [], []).services[0].conflicts).toEqual([])

    const selected = recomputeComposeConflicts(preview([unchosen]), [], ['candidate'])
    expect(selected.services[0].conflicts).toContainEqual(expect.objectContaining({ code: 'NETWORK_SELECTION_REQUIRED', blocking: true }))

    const chosen = recomputeComposeConflicts(preview([candidate({ networkOptions: ['one', 'two'], network: 'two' })]), [], ['candidate'])
    expect(chosen.services[0].conflicts).toEqual([])
  })

  it('clears stale dynamic conflicts before recomputing', () => {
    const stale = candidate({
      conflicts: [
        { code: 'CONTAINER_NAME_DUPLICATE', message: 'old', blocking: true },
        { code: 'IMAGE_MISSING', message: 'kept', blocking: true },
      ],
      alreadyExists: true,
    })
    const result = recomputeComposeConflicts(preview([stale]), [], [])
    expect(result.services[0].alreadyExists).toBe(false)
    expect(result.services[0].conflicts).toEqual([{ code: 'IMAGE_MISSING', message: 'kept', blocking: true }])
  })
})
