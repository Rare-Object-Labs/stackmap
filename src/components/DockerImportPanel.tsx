import { useEffect, useMemo, useState } from 'react'
import { SERVICE_STATUSES, type Host, type Service } from '../domain/types'
import { DockerImportError, dockerImportClient, type DockerTarget } from '../data/dockerImport'
import type { PortainerPreview } from '../data/portainerImport'
import { recomputePreviewConflicts } from '../data/portainerPreview'
import './PortainerImportPanel.css'

interface Props { hosts: Host[]; services: Service[]; onImported: () => Promise<void> }

export function DockerImportPanel({ services, onImported }: Props) {
  const [enabled, setEnabled] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [targets, setTargets] = useState<DockerTarget[]>([])
  const [open, setOpen] = useState(false)
  const [targetId, setTargetId] = useState('')
  const [preview, setPreview] = useState<PortainerPreview | null>(null)
  const [selectedServices, setSelectedServices] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const [result, setResult] = useState('')

  useEffect(() => {
    let active = true
    dockerImportClient.status().then((value) => {
      if (!active) return
      setEnabled(value.enabled)
      setTargets(value.targets)
      setTargetId(value.targets[0]?.id ?? '')
    }).catch(() => {}).finally(() => { if (active) setLoaded(true) })
    return () => { active = false }
  }, [])

  const displayedPreview = useMemo(
    () => preview && recomputePreviewConflicts(preview, services, selectedServices),
    [preview, selectedServices, services],
  )
  const importableServiceIds = useMemo(
    () => displayedPreview?.services.filter(({ alreadyBound }) => !alreadyBound).map(({ id }) => id) ?? [],
    [displayedPreview],
  )

  if (!loaded || !enabled) return null

  function close() {
    const token = preview?.previewToken
    setOpen(false); setPreview(null); setSelectedServices([]); setAcknowledged(false); setResult(''); setError('')
    if (token) void dockerImportClient.cancelPreview(token).catch(() => { /* local cancellation is immediate */ })
  }

  async function discover() {
    if (!targetId) return
    setBusy(true); setError(''); setPreview(null); setSelectedServices([]); setAcknowledged(false); setResult('')
    try {
      setPreview(await dockerImportClient.preview(targetId))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Docker discovery failed.')
    } finally { setBusy(false) }
  }

  function patchService(id: string, patch: Partial<PortainerPreview['services'][number]>) {
    setPreview((current) => current && ({ ...current, services: current.services.map((service) => service.id === id ? { ...service, ...patch } : service) }))
  }

  async function confirmImport() {
    if (!displayedPreview || !selectedServices.length || !acknowledged || busy) return
    setBusy(true); setError(''); setResult('Discovering and importing selected containers…')
    try {
      const selected = displayedPreview.services.filter(({ id }) => selectedServices.includes(id))
      const imported = await dockerImportClient.confirm(displayedPreview.previewToken, displayedPreview.expectedInventoryRevision, selected)
      setResult(`Imported ${imported.serviceIds.length} services and ${imported.hostIds.length} hosts. Inventory revision ${imported.inventoryRevision}.`)
      setPreview(null); setSelectedServices([]); setAcknowledged(false)
      try {
        await onImported()
      } catch {
        setError('The import succeeded, but StackMap could not refresh the inventory. Reload the page to see the imported records.')
      }
    } catch (caught) {
      const terminal = caught instanceof DockerImportError && ['DOCKER_PREVIEW_INVALID', 'DOCKER_PREVIEW_STALE', 'DOCKER_ALREADY_BOUND'].includes(caught.code)
      if (terminal) { setPreview(null); setSelectedServices([]); setAcknowledged(false) }
      setResult('')
      setError(caught instanceof Error ? caught.message : 'The selected containers could not be imported.')
    } finally { setBusy(false) }
  }

  const proposedHost = displayedPreview?.hosts[0]
  const hostOptions = [
    ...(proposedHost ? [{ id: proposedHost.id, label: `New: ${proposedHost.name}` }] : []),
    ...(displayedPreview?.existingHosts.map(({ id, name }) => ({ id, label: `Existing: ${name}` })) ?? []),
  ]

  return <section className="portainer-import" aria-labelledby="docker-import-title">
    <button className="button ghost" type="button" onClick={() => { if (open) close(); else setOpen(true) }} aria-expanded={open} aria-controls="docker-import-panel">{open ? 'Close Docker preview' : 'Import from Docker'}</button>
    {open && <div id="docker-import-panel" className="portainer-import-panel">
      <div><p className="eyebrow">Read-only discovery</p><h3 id="docker-import-title">Preview Docker containers</h3><p>StackMap reads only the operator-configured Docker targets and imports only the containers you explicitly select and confirm.</p></div>
      <div className="portainer-token-row">
        <label className="field"><span>Docker target</span><select value={targetId} disabled={busy} onChange={(event) => setTargetId(event.target.value)}>{targets.map((target) => <option key={target.id} value={target.id}>{target.name}</option>)}</select></label>
        <button className="button primary" type="button" disabled={!targetId || busy} onClick={discover}>{busy && !displayedPreview ? 'Connecting…' : 'Discover containers'}</button>
      </div>
      {displayedPreview && <div className="portainer-preview">
        <p><strong>{displayedPreview.hosts.length} proposed hosts</strong> and <strong>{displayedPreview.services.length} discovered containers</strong>. Inventory revision {displayedPreview.expectedInventoryRevision}. No changes have been made.</p>
        {displayedPreview.hosts.map((host) => <article className="portainer-host" key={host.id}><h4>{host.name}</h4><p>{host.operatingSystem || 'Operating system unavailable'} · IP {host.ipAddress || 'not inferred'}</p>{host.existingHostMatches.length > 0 && <p className="path-warning">Possible existing host match.</p>}</article>)}
        <div className="portainer-bulk-actions">
          <label className="portainer-service-select"><input type="checkbox" checked={importableServiceIds.length > 0 && importableServiceIds.every((id) => selectedServices.includes(id))} disabled={!importableServiceIds.length || busy} onChange={(event) => setSelectedServices(event.target.checked ? importableServiceIds : [])} />Select all services</label>
        </div>
        <div className="portainer-services">{displayedPreview.services.map((service) => {
          const checked = selectedServices.includes(service.id)
          return <article className="portainer-service" key={service.id}>
            <label className="portainer-service-select"><input type="checkbox" checked={checked} disabled={service.alreadyBound || busy} onChange={(event) => setSelectedServices((current) => event.target.checked ? [...current, service.id] : current.filter((id) => id !== service.id))} /><strong>{service.name}</strong> <span>{service.sourceState}{service.alreadyBound ? ' · imported previously' : ''}</span></label>
            <div className="form-grid">
              <label className="field"><span>Status</span><select value={service.status} onChange={(event) => patchService(service.id, { status: event.target.value as Service['status'] })}>{SERVICE_STATUSES.map((status) => <option key={status}>{status}</option>)}</select></label>
              <label className="field"><span>Target host</span><select value={service.hostId} onChange={(event) => patchService(service.id, { hostId: event.target.value })}>{hostOptions.map((host) => <option value={host.id} key={host.id}>{host.label}</option>)}</select></label>
              <label className="field"><span>Network</span><select value={service.network} onChange={(event) => patchService(service.id, { network: event.target.value })}><option value="">{service.networkOptions.length > 1 ? 'Select one network' : 'No network'}</option>{service.networkOptions.map((network) => <option key={network}>{network}</option>)}</select></label>
            </div>
            <p>{service.dockerImage} · exposure {service.exposure}</p>
            <div><strong>Ports:</strong> {service.ports.length ? service.ports.map((port) => <label key={port.id}><input type="checkbox" checked onChange={() => patchService(service.id, { ports: service.ports.filter(({ id }) => id !== port.id) })} /> {port.hostPort ?? 'unpublished'} → {port.containerPort}/{port.protocol}</label>) : 'none'}</div>
            <div><strong>Bind mounts:</strong> {service.paths.length ? <div className="portainer-bind-mounts">{service.paths.map((path) => <div className="portainer-bind-mount" key={path.id}>
              <label><input type="checkbox" checked onChange={() => patchService(service.id, { paths: service.paths.filter(({ id }) => id !== path.id) })} /> {path.hostPath} → {path.containerPath}{path.readOnly ? ' (read-only)' : ''}</label>
              <label className="field"><span>Purpose for {path.containerPath}</span><input aria-label={`${service.name} bind mount ${path.containerPath} purpose`} value={path.purpose} maxLength={4096} disabled={busy} onChange={(event) => patchService(service.id, { paths: service.paths.map((item) => item.id === path.id ? { ...item, purpose: event.target.value } : item) })} /></label>
            </div>)}</div> : 'none'}</div>
            {[...service.warnings, ...service.conflicts].map((item, index) => <p className="path-warning" key={`${item.code}-${index}`}>{item.message}</p>)}
          </article>
        })}</div>
        <div className="portainer-phase-boundary" role="group" aria-labelledby="docker-confirm-title"><strong id="docker-confirm-title">Confirm import</strong><span>Only the selected new records will be created. Existing services are never updated.</span>
          <label><input type="checkbox" checked={acknowledged} disabled={busy} onChange={(event) => setAcknowledged(event.target.checked)} /> I reviewed this selection and understand it will be added to StackMap.</label>
        </div>
        <div className="form-actions"><button className="button primary" type="button" disabled={!selectedServices.length || !acknowledged || busy || displayedPreview.services.some((service) => selectedServices.includes(service.id) && service.conflicts.some(({ blocking }) => blocking))} onClick={confirmImport}>{busy ? 'Importing…' : 'Import selected'}</button><button className="button ghost" type="button" disabled={busy} onClick={close}>Cancel preview</button></div>
      </div>}
      {result && <p className="notice success" role="status">{result}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>}
  </section>
}
