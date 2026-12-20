import { useEffect, useState } from 'react'
import { dockerSyncClient, type DockerSyncOverview, type DockerSyncStatus } from '../data/dockerSync'

const SUMMARY_LABELS: Array<[keyof DockerSyncStatus['summary'], string]> = [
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

export function DockerSyncPanel() {
  const [overview, setOverview] = useState<DockerSyncOverview | null>(null)
  const [busyTarget, setBusyTarget] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    dockerSyncClient.status()
      .then((value) => { if (active) setOverview(value) })
      .catch(() => { /* the status card is optional; import flow still works */ })
    return () => { active = false }
  }, [])

  if (!overview?.enabled) return null

  async function syncNow(targetId: string) {
    if (busyTarget) return
    setBusyTarget(targetId)
    setError('')
    try {
      const status = await dockerSyncClient.trigger(targetId)
      setOverview((current) => current && ({
        ...current,
        targets: current.targets.map((target) => target.id === targetId ? { ...target, status } : target),
      }))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Docker synchronization failed.')
      try {
        const fresh = await dockerSyncClient.status()
        setOverview(fresh)
      } catch { /* keep the last known status */ }
    } finally {
      setBusyTarget('')
    }
  }

  return (
    <section className="portainer-import" aria-labelledby="docker-sync-title">
      <div className="portainer-import-panel">
        <div>
          <p className="eyebrow">Read-only reconciliation</p>
          <h3 id="docker-sync-title">Automatic Docker sync</h3>
          <p>Runs on the configured interval for each enabled target and only creates or fills records. It never deletes or retires a service, and it keeps fields you changed manually.</p>
        </div>
        {overview.targets.map((target) => {
          const status = target.status
          const entries = SUMMARY_LABELS
            .map(([key, label]) => [label, status.summary[key]] as const)
            .filter(([, value]) => typeof value === 'number' && value > 0)
          const active = busyTarget === target.id || status.running
          return (
            <div key={target.id} className="portainer-preview">
              <h4>{target.name}</h4>
              <p>Every {formatInterval(status.intervalMs)}. {active
                ? 'Sync in progress…'
                : status.lastError
                  ? `Last sync failed: ${status.lastError}`
                  : `Last synced: ${formatTime(status.lastSuccessAt)}`}</p>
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
                <button className="button primary" type="button" disabled={Boolean(busyTarget) || status.running} aria-busy={active} onClick={() => void syncNow(target.id)}>
                  {active ? 'Syncing…' : 'Sync now'}
                </button>
              </div>
            </div>
          )
        })}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
    </section>
  )
}
