import { useEffect, useState } from 'react'
import type { Host, Service } from '../domain/types'
import { PortainerImportPanel } from './PortainerImportPanel'
import { PortainerSyncPanel } from './PortainerSyncPanel'
import { DockerImportPanel } from './DockerImportPanel'
import { DockerSyncPanel } from './DockerSyncPanel'
import { ComposeImportPanel } from './ComposeImportPanel'
import { dockerImportClient } from '../data/dockerImport'
import { composeImportClient } from '../data/composeImport'
import './DiscoveryPanel.css'

interface Props {
  hosts: Host[]
  services: Service[]
  onImported: () => Promise<void>
}

type Source = 'portainer' | 'docker' | 'compose'

const SOURCE_LABELS: Record<Source, string> = {
  portainer: 'Portainer',
  docker: 'Docker',
  compose: 'Compose YAML',
}

export function DiscoveryPanel({ hosts, services, onImported }: Props) {
  const [dockerEnabled, setDockerEnabled] = useState(false)
  const [composeEnabled, setComposeEnabled] = useState(false)
  const [source, setSource] = useState<Source>('portainer')

  useEffect(() => {
    let active = true
    dockerImportClient.status().then((status) => { if (active) setDockerEnabled(status.enabled) }).catch(() => {})
    composeImportClient.status().then((status) => { if (active) setComposeEnabled(status.enabled) }).catch(() => {})
    return () => { active = false }
  }, [])

  const sources: Source[] = ['portainer', ...(dockerEnabled ? ['docker' as const] : []), ...(composeEnabled ? ['compose' as const] : [])]
  const activeSource = sources.includes(source) ? source : 'portainer'

  return (
    <section className="discovery" aria-labelledby="discovery-title">
      <div className="discovery-header">
        <div>
          <p className="eyebrow">Inventory discovery</p>
          <h2 id="discovery-title">Import services</h2>
        </div>
        <div className="discovery-tabs" role="tablist" aria-label="Discovery sources">
          {sources.map((item) => (
            <button
              key={item}
              className="discovery-tab"
              type="button"
              role="tab"
              id={`discovery-tab-${item}`}
              aria-selected={activeSource === item}
              aria-controls={`discovery-panel-${item}`}
              onClick={() => setSource(item)}
            >
              {SOURCE_LABELS[item]}
            </button>
          ))}
        </div>
      </div>
      <div id={`discovery-panel-${activeSource}`} role="tabpanel" aria-labelledby={`discovery-tab-${activeSource}`}>
        {activeSource === 'portainer' && <><PortainerSyncPanel /><PortainerImportPanel hosts={hosts} services={services} onImported={onImported} /></>}
        {activeSource === 'docker' && <><DockerSyncPanel /><DockerImportPanel hosts={hosts} services={services} onImported={onImported} /></>}
        {activeSource === 'compose' && <ComposeImportPanel hosts={hosts} services={services} onImported={onImported} />}
      </div>
    </section>
  )
}
