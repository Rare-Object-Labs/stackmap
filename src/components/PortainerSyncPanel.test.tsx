import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PortainerSyncPanel } from './PortainerSyncPanel'
import { portainerSyncClient, type PortainerSyncStatus } from '../data/portainerSync'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const status = (overrides: Partial<PortainerSyncStatus> = {}): PortainerSyncStatus => ({
  enabled: true,
  running: false,
  intervalMs: 300_000,
  lastError: '',
  consecutiveFailures: 0,
  backoffMs: 0,
  summary: {},
  ...overrides,
})

describe('PortainerSyncPanel', () => {
  it('stays absent when sync is not configured', async () => {
    vi.spyOn(portainerSyncClient, 'status').mockResolvedValue(status({ enabled: false }))
    render(<PortainerSyncPanel />)
    await waitFor(() => expect(portainerSyncClient.status).toHaveBeenCalled())
    expect(screen.queryByRole('heading', { name: 'Automatic Portainer sync' })).not.toBeInTheDocument()
  })

  it('shows interval, result counts, and runs an explicit sync', async () => {
    const user = userEvent.setup()
    vi.spyOn(portainerSyncClient, 'status').mockResolvedValue(status({
      lastSuccessAt: '2026-12-15T12:00:00.000Z',
      summary: { createdServices: 2, manualFieldsPreserved: 1 },
    }))
    vi.spyOn(portainerSyncClient, 'trigger').mockResolvedValue(status({ summary: { updatedServices: 1 } }))
    render(<PortainerSyncPanel />)

    expect(await screen.findByText(/Runs every 5 minutes/)).toBeVisible()
    expect(screen.getByText(/Last synced:/)).toBeVisible()
    expect(screen.getByText(/2 created, 1 manual fields kept/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Sync now' }))
    await waitFor(() => expect(portainerSyncClient.trigger).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/1 updated/)).toBeVisible()
  })

  it('shows a backoff error and reports a failed manual sync', async () => {
    const user = userEvent.setup()
    vi.spyOn(portainerSyncClient, 'status')
      .mockResolvedValueOnce(status({ lastError: 'Portainer rejected the API token.', consecutiveFailures: 2, backoffMs: 600_000, nextAttemptAt: '2026-12-15T13:00:00.000Z' }))
      .mockResolvedValue(status({ lastError: 'Portainer rejected the API token.', consecutiveFailures: 3, backoffMs: 1_200_000 }))
    vi.spyOn(portainerSyncClient, 'trigger').mockRejectedValue(new Error('Portainer rejected the API token.'))
    render(<PortainerSyncPanel />)

    expect(await screen.findByText(/Last sync failed: Portainer rejected the API token/)).toBeVisible()
    expect(screen.getByText(/2 consecutive failures/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Sync now' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Portainer rejected the API token.')
  })
})
