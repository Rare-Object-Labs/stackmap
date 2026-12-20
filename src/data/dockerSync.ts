export interface DockerSyncStatus {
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

export interface DockerSyncTargetStatus {
  id: string
  name: string
  status: DockerSyncStatus
}

export interface DockerSyncOverview {
  enabled: boolean
  targets: DockerSyncTargetStatus[]
}

export class DockerSyncError extends Error {
  constructor(message: string, public readonly code: string) { super(message) }
}

export class DockerSyncClient {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  status() {
    return this.request<DockerSyncOverview>('/api/v1/docker/sync/status')
  }

  trigger(targetId: string) {
    return this.request<DockerSyncStatus>('/api/v1/docker/sync', {
      method: 'POST',
      body: JSON.stringify({ targetId }),
    })
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response
    try {
      response = await this.fetcher.call(globalThis, path, {
        ...init,
        headers: init?.body ? { 'content-type': 'application/json' } : undefined,
      })
    } catch {
      throw new DockerSyncError('StackMap could not reach the server.', 'NETWORK_ERROR')
    }
    const payload = await response.json().catch(() => undefined) as { data?: T; error?: { code?: string; message?: string } } | undefined
    if (!response.ok || payload?.data === undefined) {
      throw new DockerSyncError(payload?.error?.message ?? 'Docker synchronization failed.', payload?.error?.code ?? 'REQUEST_FAILED')
    }
    return payload.data
  }
}

export const dockerSyncClient = new DockerSyncClient()
