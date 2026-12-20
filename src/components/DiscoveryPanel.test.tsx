import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DiscoveryPanel } from './DiscoveryPanel'
import { portainerImportClient } from '../data/portainerImport'
import { dockerImportClient } from '../data/dockerImport'
import { composeImportClient } from '../data/composeImport'
import { portainerSyncClient } from '../data/portainerSync'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

function mockSources({ portainer, docker, compose }: { portainer: boolean; docker: boolean; compose: boolean }) {
  vi.spyOn(portainerImportClient, 'status').mockResolvedValue({ enabled: portainer })
  vi.spyOn(dockerImportClient, 'status').mockResolvedValue({
    enabled: docker,
    targets: docker ? [{ id: 'lab', name: 'Docker lab' }] : [],
  })
  vi.spyOn(composeImportClient, 'status').mockResolvedValue({ enabled: compose })
  vi.spyOn(portainerSyncClient, 'status').mockResolvedValue({
    enabled: false, running: false, intervalMs: 0, lastError: '', consecutiveFailures: 0, backoffMs: 0, summary: {},
  })
}

describe('DiscoveryPanel', () => {
  it('opens on Portainer and hides sources that are not configured', async () => {
    mockSources({ portainer: true, docker: false, compose: false })
    render(<DiscoveryPanel hosts={[]} services={[]} onImported={vi.fn()} />)

    expect(screen.getByRole('tab', { name: 'Portainer' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toBeVisible()
    expect(await screen.findByRole('button', { name: 'Import from Portainer' })).toBeVisible()

    await waitFor(() => expect(dockerImportClient.status).toHaveBeenCalled())
    expect(screen.queryByRole('tab', { name: 'Docker' })).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Compose YAML' })).not.toBeInTheDocument()
  })

  it('reveals enabled sources and switches between them without visiting the network directly', async () => {
    mockSources({ portainer: true, docker: true, compose: true })
    const user = userEvent.setup()
    render(<DiscoveryPanel hosts={[]} services={[]} onImported={vi.fn()} />)

    await user.click(await screen.findByRole('tab', { name: 'Docker' }))
    expect(await screen.findByRole('button', { name: 'Import from Docker' })).toBeVisible()

    await user.click(screen.getByRole('tab', { name: 'Compose YAML' }))
    expect(await screen.findByRole('button', { name: 'Import from Compose' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Import from Docker' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Portainer' }))
    expect(await screen.findByRole('button', { name: 'Import from Portainer' })).toBeVisible()
  })
})
