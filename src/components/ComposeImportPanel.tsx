import { useMemo, useRef, useState } from 'react'
import { SERVICE_STATUSES, type Host, type Service } from '../domain/types'
import { ComposeImportError, composeImportClient, type ComposePreview, type ComposeServiceCandidate } from '../data/composeImport'
import { recomputeComposeConflicts } from '../data/composePreview'
import './PortainerImportPanel.css'

interface Props { hosts: Host[]; services: Service[]; onImported: () => Promise<void> }

/**
 * Safe Compose YAML paste/upload. Parsing happens on the server with a restricted
 * schema and no execution or interpolation; environment values, secrets,
 * configs, labels, and commands are never collected.
 */
export function ComposeImportPanel({ hosts, services, onImported }: Props) {
  const [open, setOpen] = useState(false)
  const [yamlText, setYamlText] = useState('')
  const [hostId, setHostId] = useState('')
  const [preview, setPreview] = useState<ComposePreview | null>(null)
  const [selectedServices, setSelectedServices] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const [result, setResult] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)

  const displayedPreview = useMemo(
    () => preview && recomputeComposeConflicts(preview, services, selectedServices),
    [preview, selectedServices, services],
  )
  const importableServiceIds = useMemo(
    () => displayedPreview?.services.filter(({ alreadyExists }) => !alreadyExists).map(({ id }) => id) ?? [],
    [displayedPreview],
  )
  const allSelected = importableServiceIds.length > 0 && importableServiceIds.every((id) => selectedServices.includes(id))
  const blockingSelection = displayedPreview?.services.some(
    (service) => selectedServices.includes(service.id) && service.conflicts.some(({ blocking }) => blocking),
  ) ?? false

  const hostOptions = useMemo(
    () => preview?.existingHosts.map(({ id, name }) => ({ id, label: name })) ?? hosts.map(({ id, name }) => ({ id, label: name })),
    [hosts, preview],
  )

  function reset() {
    setPreview(null); setSelectedServices([]); setAcknowledged(false); setResult(''); setError(''); setYamlText(''); setHostId('')
    if (fileInput.current) fileInput.current.value = ''
  }

  async function upload(file: File | undefined) {
    if (!file) return
    setError(''); setResult(''); setPreview(null); setSelectedServices([]); setAcknowledged(false)
    try {
      setYamlText(await file.text())
    } catch {
      setError('The selected file could not be read.')
    }
  }

  async function buildPreview() {
    if (!yamlText.trim() || busy) return
    setBusy(true); setError(''); setResult(''); setPreview(null); setSelectedServices([]); setAcknowledged(false)
    try {
      setPreview(await composeImportClient.preview(yamlText, hostId))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Compose preview failed.')
    } finally { setBusy(false) }
  }

  async function cancel() {
    const token = preview?.previewToken
    reset()
    setOpen(false)
    if (token) {
      try { await composeImportClient.cancelPreview(token) } catch { /* local cancellation is immediate */ }
    }
  }

  function patchService(id: string, patch: Partial<ComposeServiceCandidate>) {
    setPreview((current) => current && ({ ...current, services: current.services.map((service) => service.id === id ? { ...service, ...patch } : service) }))
  }

  async function confirmImport() {
    if (!displayedPreview || !selectedServices.length || !acknowledged || busy || blockingSelection) return
    setBusy(true); setError(''); setResult('Importing selected services…')
    try {
      const selected = displayedPreview.services.filter(({ id }) => selectedServices.includes(id))
      const imported = await composeImportClient.confirm(displayedPreview.previewToken, displayedPreview.expectedInventoryRevision, selected)
      setResult(`Imported ${imported.serviceIds.length} services. Inventory revision ${imported.inventoryRevision}.`)
      setPreview(null); setSelectedServices([]); setAcknowledged(false); setYamlText('')
      if (fileInput.current) fileInput.current.value = ''
      try {
        await onImported()
      } catch {
        setError('The import succeeded, but StackMap could not refresh the inventory. Reload the page to see the imported records.')
      }
    } catch (caught) {
      const terminal = caught instanceof ComposeImportError && ['COMPOSE_PREVIEW_INVALID', 'COMPOSE_PREVIEW_STALE', 'COMPOSE_ALREADY_EXISTS'].includes(caught.code)
      if (terminal) { setPreview(null); setSelectedServices([]); setAcknowledged(false) }
      setResult('')
      setError(caught instanceof Error ? caught.message : 'The selected services could not be imported.')
    } finally { setBusy(false) }
  }

  return <section className="portainer-import" aria-labelledby="compose-import-title">
    <button className="button ghost" type="button" onClick={() => { if (open) void cancel(); else setOpen(true) }} aria-expanded={open} aria-controls="compose-import-panel">{open ? 'Close Compose preview' : 'Import from Compose'}</button>
    {open && <div id="compose-import-panel" className="portainer-import-panel">
      <div><p className="eyebrow">Safe YAML import</p><h3 id="compose-import-title">Preview Compose services</h3><p>Paste or upload Compose YAML. Parsing never runs or interpolates the file, and StackMap imports only the services you explicitly select and confirm. Environment values, secrets, configs, labels, and commands are ignored.</p></div>
      {!preview && <>
        <label className="field"><span>Compose YAML</span><textarea rows={12} value={yamlText} disabled={busy} spellCheck={false} placeholder={'services:\n  app:\n    image: example/app:latest\n    ports:\n      - "8080:80"'} onChange={(event) => setYamlText(event.target.value)} /></label>
        <div className="portainer-token-row">
          <label className="field"><span>Upload a Compose file</span><input ref={fileInput} type="file" accept=".yml,.yaml,application/yaml,text/yaml,text/x-yaml,text/plain" disabled={busy} onChange={(event) => { void upload(event.target.files?.[0]) }} /></label>
          <label className="field"><span>Target host</span><select value={hostId} disabled={busy} onChange={(event) => setHostId(event.target.value)}><option value="">No host</option>{hosts.map((host) => <option value={host.id} key={host.id}>{host.name}</option>)}</select></label>
        </div>
        <div className="form-actions"><button className="button primary" type="button" disabled={!yamlText.trim() || busy} onClick={buildPreview}>{busy ? 'Parsing…' : 'Build preview'}</button><button className="button ghost" type="button" disabled={busy} onClick={() => void cancel()}>Cancel</button></div>
      </>}
      {displayedPreview && <div className="portainer-preview">
        <p><strong>{displayedPreview.services.length} Compose services</strong>. Inventory revision {displayedPreview.expectedInventoryRevision}. No changes have been made. These are declared Compose records, not live container state.</p>
        <div className="portainer-bulk-actions">
          <label className="portainer-service-select"><input type="checkbox" checked={allSelected} disabled={!importableServiceIds.length || busy} onChange={(event) => setSelectedServices(event.target.checked ? importableServiceIds : [])} />Select all services</label>
        </div>
        <div className="portainer-services">{displayedPreview.services.map((service) => {
          const checked = selectedServices.includes(service.id)
          return <article className="portainer-service" key={service.id}>
            <label className="portainer-service-select"><input type="checkbox" checked={checked} disabled={service.alreadyExists || busy} onChange={(event) => setSelectedServices((current) => event.target.checked ? [...current, service.id] : current.filter((id) => id !== service.id))} /><strong>{service.sourceService}</strong> <span>{service.containerName}{service.alreadyExists ? ' · already exists' : ''}</span></label>
            <div className="form-grid">
              <label className="field"><span>Status</span><select value={service.status} disabled={!checked} onChange={(event) => patchService(service.id, { status: event.target.value as Service['status'] })}>{SERVICE_STATUSES.map((status) => <option key={status}>{status}</option>)}</select></label>
              <label className="field"><span>Target host</span><select value={service.hostId ?? ''} disabled={!checked} onChange={(event) => patchService(service.id, { hostId: event.target.value })}><option value="">No host</option>{hostOptions.map((host) => <option value={host.id} key={host.id}>{host.label}</option>)}</select></label>
              <label className="field"><span>Network</span><select value={service.network} disabled={!checked} onChange={(event) => patchService(service.id, { network: event.target.value })}><option value="">{service.networkOptions.length > 1 ? 'Select one network' : 'No network'}</option>{service.networkOptions.map((network) => <option key={network}>{network}</option>)}</select></label>
            </div>
            <p>{service.dockerImage || 'Build-only service'} · exposure {service.exposure}</p>
            <div><strong>Ports:</strong> {service.ports.length ? service.ports.map((port) => <label key={port.id}><input type="checkbox" checked disabled={!checked} onChange={() => patchService(service.id, { ports: service.ports.filter(({ id }) => id !== port.id) })} /> {port.hostPort ?? 'unpublished'} → {port.containerPort}/{port.protocol}</label>) : 'none'}</div>
            <div><strong>Bind mounts:</strong> {service.paths.length ? <div className="portainer-bind-mounts">{service.paths.map((path) => <div className="portainer-bind-mount" key={path.id}>
              <label><input type="checkbox" checked disabled={!checked} onChange={() => patchService(service.id, { paths: service.paths.filter(({ id }) => id !== path.id) })} /> {path.hostPath} → {path.containerPath}{path.readOnly ? ' (read-only)' : ''}</label>
              <label className="field"><span>Purpose for {path.containerPath}</span><input aria-label={`${service.sourceService} bind mount ${path.containerPath} purpose`} value={path.purpose} maxLength={4096} disabled={!checked || busy} onChange={(event) => patchService(service.id, { paths: service.paths.map((item) => item.id === path.id ? { ...item, purpose: event.target.value } : item) })} /></label>
            </div>)}</div> : 'none'}</div>
            {[...service.warnings, ...service.conflicts].map((item, index) => <p className="path-warning" key={`${item.code}-${index}`}>{item.message}</p>)}
          </article>
        })}</div>
        <div className="portainer-phase-boundary" role="group" aria-labelledby="compose-confirm-title"><strong id="compose-confirm-title">Confirm import</strong><span>Only the selected new records will be created. Existing services are never updated.</span>
          <label><input type="checkbox" checked={acknowledged} disabled={busy} onChange={(event) => setAcknowledged(event.target.checked)} /> I reviewed this selection and understand it will be added to StackMap.</label>
        </div>
        <div className="form-actions"><button className="button primary" type="button" disabled={!selectedServices.length || !acknowledged || busy || blockingSelection} onClick={confirmImport}>{busy ? 'Importing…' : 'Import selected'}</button><button className="button ghost" type="button" disabled={busy} onClick={() => void cancel()}>Cancel preview</button></div>
      </div>}
      {result && <p className="notice success" role="status">{result}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>}
  </section>
}
