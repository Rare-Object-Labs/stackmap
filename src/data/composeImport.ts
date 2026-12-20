import type { Host, Service } from '../domain/types'

export interface ComposeWarning { code: string; message: string }
export interface ComposeConflict { code: string; message: string; blocking: boolean }

export interface ComposeServiceCandidate extends Service {
  sourceService: string
  networkOptions: string[]
  warnings: ComposeWarning[]
  conflicts: ComposeConflict[]
  alreadyExists: boolean
}

export interface ComposePreview {
  previewToken: string
  expectedInventoryRevision: number
  services: ComposeServiceCandidate[]
  existingHosts: Array<Pick<Host, 'id' | 'name' | 'ipAddress'>>
}

export class ComposeImportError extends Error {
  constructor(message: string, public readonly code: string) { super(message) }
}

export class ComposeImportClient {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  status() {
    return this.request<{ enabled: boolean }>('/api/v1/compose/status')
  }

  preview(yaml: string, hostId: string) {
    return this.request<ComposePreview>('/api/v1/compose/previews', {
      method: 'POST',
      body: JSON.stringify({ yaml, hostId }),
    })
  }

  confirm(previewToken: string, expectedInventoryRevision: number, selectedServices: ComposeServiceCandidate[]) {
    return this.request<{ inventoryRevision: number; serviceIds: string[] }>('/api/v1/compose/imports', {
      method: 'POST',
      body: JSON.stringify({ previewToken, expectedInventoryRevision, selectedServices, acknowledged: true }),
    })
  }

  cancelPreview(token: string) {
    return this.request<null>(`/api/v1/compose/previews/${encodeURIComponent(token)}`, { method: 'DELETE' })
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response
    try {
      response = await this.fetcher.call(globalThis, path, {
        ...init,
        headers: init?.body ? { 'content-type': 'application/json' } : undefined,
      })
    } catch {
      throw new ComposeImportError('StackMap could not reach the server.', 'NETWORK_ERROR')
    }
    const payload = await response.json().catch(() => undefined) as { data?: T; error?: { code?: string; message?: string } } | undefined
    if (!response.ok || payload?.data === undefined) {
      throw new ComposeImportError(payload?.error?.message ?? 'Compose preview failed.', payload?.error?.code ?? 'REQUEST_FAILED')
    }
    return payload.data
  }
}

export const composeImportClient = new ComposeImportClient()
