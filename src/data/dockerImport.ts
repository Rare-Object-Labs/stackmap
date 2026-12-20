import type { PortainerPreview, PortainerServiceCandidate } from './portainerImport'

export interface DockerTarget {
  id: string
  name: string
}

export interface DockerStatus {
  enabled: boolean
  targets: DockerTarget[]
}

export class DockerImportError extends Error {
  constructor(message: string, public readonly code: string) { super(message) }
}

export class DockerImportClient {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  status() {
    return this.request<DockerStatus>('/api/v1/docker/status')
  }

  preview(targetId: string) {
    return this.request<PortainerPreview>('/api/v1/docker/previews', {
      method: 'POST',
      body: JSON.stringify({ targetId }),
    })
  }

  confirm(previewToken: string, expectedInventoryRevision: number, selectedServices: PortainerServiceCandidate[]) {
    return this.request<{ inventoryRevision: number; hostIds: string[]; serviceIds: string[] }>('/api/v1/docker/imports', {
      method: 'POST',
      body: JSON.stringify({ previewToken, expectedInventoryRevision, selectedServices, acknowledged: true }),
    })
  }

  cancelPreview(token: string) {
    return this.request<null>(`/api/v1/docker/previews/${encodeURIComponent(token)}`, { method: 'DELETE' })
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response
    try {
      response = await this.fetcher.call(globalThis, path, {
        ...init,
        headers: init?.body ? { 'content-type': 'application/json' } : undefined,
      })
    } catch {
      throw new DockerImportError('StackMap could not reach the server.', 'NETWORK_ERROR')
    }
    const payload = await response.json().catch(() => undefined) as { data?: T; error?: { code?: string; message?: string } } | undefined
    if (!response.ok || payload?.data === undefined) {
      throw new DockerImportError(payload?.error?.message ?? 'Docker discovery failed.', payload?.error?.code ?? 'REQUEST_FAILED')
    }
    return payload.data
  }
}

export const dockerImportClient = new DockerImportClient()
