import { useEffect, useState } from 'react'
import { portainerSyncClient, type PortainerSyncStatus } from '../data/portainerSync'

const SUMMARY_LABELS: Array<[keyof PortainerSyncStatus['summary'], string]> = [
  ['createdServices', 'created'],
  ['updatedServices', 'updated'],
  ['missingContainers', 'no longer observed'],
  ['manualFieldsPreserved', 'manual fields kept'],
  ['conflicts', 'conflicts'],
  ['secretMountsSkipped', 'secret mounts skipped'],
  ['namedVolumesSkipped', 'named volumes skipped'],
  ['dependencyLinks', 'dependency links'],
  ['dependencyUnknown', 'dependencies unknown'],
  ['stoppedContainers', 'stopped containers'],
]

function formatInterval(milliseconds: number): string {
  if (milliseconds < 60_000) return `${Math.max(1, Math.round(milliseconds / 1000))} seconds`
  if (milliseconds < 3_600_000) return `${Math.round(milliseconds / 60_000)} minutes`
  return `${Math.round(milliseconds / 3_600_000)} hours`
}

function formatTime(value: string | undefined): string {
  if (!value) return 'never'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function PortainerSyncPanel() {
  const [status, setStatus] = useState<PortainerSyncStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    portainerSyncClient.status()
      .then((value) => { if (active) setStatus(value) })
      .catch(() => { /* the status card is optional; the import flow still works */ })
    return () => { active = false }
  }, [])

  if (!status?.enabled) return null

  async function syncNow() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      setStatus(await portainerSyncClient.trigger())
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Portainer synchronization failed.')
      try { setStatus(await portainerSyncClient.status()) } catch { /* keep the last known status */ }
    } finally {
      setBusy(false)
    }
  }

  const entries = SUMMARY_LABELS
    .map(([key, label]) => [label, status.summary[key]] as const)
    .filter(([, value]) => typeof value === 'number' && value > 0)

  return (
    <section className="portainer-import" aria-labelledby="portainer-sync-title">
      <div className="portainer-import-panel">
        <div>
          <p className="eyebrow">Read-only reconciliation</p>
          <h3 id="portainer-sync-title">Automatic Portainer sync</h3>
          <p>Runs every {formatInterval(status.intervalMs)} and only creates or fills records. It never deletes or retires a service, and it keeps fields you changed manually.</p>
        </div>
        <p>
          {busy || status.running
            ? 'Sync in progress…'
            : status.lastError
              ? `Last sync failed: ${status.lastError}`
              : `Last synced: ${formatTime(status.lastSuccessAt)}`}
        </p>
        {status.consecutiveFailures > 0 && (
          <p className="path-warning">
            {status.consecutiveFailures} consecutive {status.consecutiveFailures === 1 ? 'failure' : 'failures'}; retrying with backoff, next attempt {formatTime(status.nextAttemptAt)}.
          </p>
        )}
        {entries.length > 0 && (
          <p className="notice success" role="status">
            Last result: {entries.map(([label, value]) => `${value} ${label}`).join(', ')}.
          </p>
        )}
        <div className="form-actions">
          <button className="button primary" type="button" disabled={busy || status.running} aria-busy={busy || status.running} onClick={() => void syncNow()}>
            {busy || status.running ? 'Syncing…' : 'Sync now'}
          </button>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
    </section>
  )
}
