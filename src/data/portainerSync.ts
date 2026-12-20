export interface PortainerSyncStatus {
  enabled: boolean
  running: boolean
  intervalMs: number
  lastAttemptAt?: string
  lastSuccessAt?: string
  lastError: string
  consecutiveFailures: number
  nextAttemptAt?: string
  backoffMs: number
  summary: Record<string, number>
}

export class PortainerSyncError extends Error {
  constructor(message: string, public readonly code: string) { super(message) }
}

export class PortainerSyncClient {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  status() {
    return this.request<PortainerSyncStatus>('/api/v1/portainer/sync/status')
  }

  trigger() {
    return this.request<PortainerSyncStatus>('/api/v1/portainer/sync', { method: 'POST', body: '{}' })
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response
    try {
      response = await this.fetcher.call(globalThis, path, {
        ...init,
        headers: init?.body ? { 'content-type': 'application/json' } : undefined,
      })
    } catch {
      throw new PortainerSyncError('StackMap could not reach the server.', 'NETWORK_ERROR')
    }
    const payload = await response.json().catch(() => undefined) as { data?: T; error?: { code?: string; message?: string } } | undefined
    if (!response.ok || payload?.data === undefined) {
      throw new PortainerSyncError(payload?.error?.message ?? 'Portainer synchronization failed.', payload?.error?.code ?? 'REQUEST_FAILED')
    }
    return payload.data
  }
}

export const portainerSyncClient = new PortainerSyncClient()
