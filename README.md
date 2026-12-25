# StackMap

StackMap is a self-hosted homelab inventory and planning application for documenting Docker services, hosts, ports, paths, networks, exposure, and dependencies.

## What StackMap Does

Homelab details often end up scattered across Compose files, notes, bookmarks, spreadsheets, and memory. StackMap provides one structured place to record what runs where, how services are connected, which ports and paths they use, and where configuration may be incomplete.

Only a service name is required, so incomplete plans can be recorded and refined later. StackMap does not require an account or external service.

The production application is the self-hosted container described below. A separate public demo is live
at [stackmap.rareobjectlabs.app](https://stackmap.rareobjectlabs.app). It contains bundled sample data
only: edits remain in memory for the current page session and reset on refresh, with no StackMap server
connection or user-data upload.

## Features

- Host and service inventories
- Optional container names, Docker images, descriptions, application URLs, and internal addresses
- Multiple port and path mappings per service
- Service dependencies, Docker networks, and exposure documentation
- Duplicate host-port and active container-name detection
- Warnings for incomplete records and path mappings
- Port Map grouped by host, with search, filtering, conflicts, and edit actions
- Path Map grouped by host and path, with shared-path details, warnings, search, filtering, and edit actions
- Service search and filters for status, host, network, and exposure
- Manual, read-only Portainer discovery with reviewable, create-only imports
- Opt-in continuous read-only Portainer reconciliation with configurable polling and Sync now
- Opt-in continuous read-only Docker reconciliation per configured Docker target
- Portainer preview controls for individual or bulk service selection and target-host assignment
- Restricted Docker Engine discovery for operator-configured targets, with the same reviewable, create-only import
- Safe Compose YAML paste or upload that never executes or interpolates the file
- Light, dark, and system themes, with the preference persisted in production
- Versioned JSON export of the current server inventory
- Shared durable inventory in SQLite through the same-origin API

## Deploy with Portainer

The production container is published at `ghcr.io/rare-object-labs/stackmap`. Use a pinned,
versioned tag for a predictable deployment, for example `ghcr.io/rare-object-labs/stackmap:1.6.0`.
Every dispatched release publishes a version tag and a `sha-<commit>` tag; the image digest is the
immutable reference. A `latest` tag is produced only when publication is explicitly dispatched from
the default branch, so pin the exact versioned tag (or digest) you validated rather than relying on
`latest`. Ordinary `main` merges and tag pushes validate without publishing an image; image
publication remains an explicitly dispatched workflow.

1. Open Portainer.
2. Select **Stacks**.
3. Select **Add stack**.
4. Name the stack `stackmap`.
5. Select **Web editor**.
6. Paste the YAML below.
7. Select **Deploy the stack**.
8. Open `http://127.0.0.1:8088` on the Docker host itself.

```yaml
---
services:
  stackmap:
    image: ghcr.io/rare-object-labs/stackmap:1.6.0
    init: true
    container_name: stackmap
    environment:
      - TZ=Etc/UTC
    ports:
      - "127.0.0.1:8088:8080"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
      start_period: 20s
      timeout: 3s
      interval: 15s
      retries: 3
    restart: unless-stopped
    read_only: true
    volumes:
      - /path/to/stackmap/config:/config
    tmpfs:
      - /tmp
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
```

StackMap stores its authoritative inventory in `/config/stackmap.db`. Replace `/path/to/stackmap/config` with a writable persistent directory on the Docker host and include that directory in normal host-level backups.

The example binds to `127.0.0.1:8088`, so StackMap is reachable only from the Docker host itself by default. To use it from another machine, either keep the loopback bind and connect over an SSH tunnel (for example `ssh -L 8088:127.0.0.1:8088 user@docker-host`), or bind a private interface or LAN address explicitly (for example `192.168.1.10:8088:8080`), then firewall and authenticate access as described in [Network exposure and authentication](#network-exposure-and-authentication). Change `TZ=Etc/UTC` to the appropriate IANA timezone for the Docker host.

Browsers and devices using the same StackMap server share its SQLite inventory. StackMap does not access or delete browser-local IndexedDB data. Operators who did not complete the earlier migration workflow must recover that data with a compatible older release or an existing JSON export.

For the complete deployment, permissions, health, backup, restore, upgrade, rollback, and recovery
procedure, see [Deployment and operations](docs/deployment-and-operations.md).

### Updating in Portainer

1. Download a server JSON backup.
2. Stop StackMap cleanly and make a cold backup of the complete `/config` directory.
3. Open the StackMap stack and re-pull the intended image.
4. Update the stack without changing the `/config` mount.
5. Wait for the container to become healthy, then refresh the browser and verify the inventory.

Database schemas migrate forward automatically and transactionally. An image that does not recognize
the mounted database schema exits instead of serving or rewriting inventory; inspect the container log
for the unsupported migration version. Image rollback is safe only when the older image supports the
current database schema. Otherwise, stop StackMap and restore the matching cold `/config` backup before
starting the older image.

## Usage

1. Create the hosts that run or will run homelab services.
2. Add services and assign them to hosts when known.
3. Record ports, paths, networks, exposure, dependencies, and notes.
4. Review the Port Map and Path Map for conflicts, shared paths, and incomplete entries.
5. Resolve useful warnings as information becomes available.
6. Export JSON backups regularly.

## Public Demo

The Cloudflare Pages site is an isolated product demonstration, not a hosted StackMap account or a
deployment option for production inventory. It starts with a bundled sample homelab, clearly labels
itself as a demo, and discards all changes when the page refreshes or closes. It does not use the
production API, SQLite, IndexedDB, `localStorage`, or `sessionStorage`, and it provides no backup upload
or restore controls.

Developers can validate the exact static artifact locally:

```powershell
npm ci
npm run build:demo
npm run test:e2e:demo
```

`npm run build:demo` writes `dist-demo`, copies the Cloudflare Pages SPA redirect, and fails if the
artifact contains known production API, SQLite, IndexedDB, or browser-storage paths. The normal
`npm run build` command still produces the self-hosted HTTP/SQLite application in `dist` and
`dist-server`.

## Data Storage

StackMap stores all normal production inventory in SQLite at `/config/stackmap.db`. The React application reads and writes that inventory only through the same-origin HTTP API. Container restart or recreation with the same `/config` mount preserves inventory, and independent browsers see the same records.

Legacy IndexedDB records remain browser-local and untouched, but StackMap no longer detects, reads, writes, migrates, or deletes them. SQLite remains the only production-authoritative inventory datastore. Databases that already received a completed legacy migration remain compatible and retain their migration receipt metadata.

## Backup and Restore

Use **Download server backup** to save a versioned JSON backup of the authoritative SQLite inventory. The file contains complete hosts and services, including ordered ports, paths, dependencies, IDs, and timestamps; it is not a raw SQLite database file.

To restore, select a server-backup JSON file, preview its summary, read the destructive warning, and explicitly acknowledge replacement. Restore replaces the complete server inventory atomically. If inventory changes after preview, StackMap rejects confirmation and requires a new preview. Keep `/config` persistently mounted so restored data survives container replacement.

The retired browser migration workflow is not part of backup or restore. Server backup and restore continue to operate only on the authoritative SQLite inventory and do not inspect or modify browser storage.

## Network exposure and authentication

StackMap does not include user accounts or authentication. Do not publish it directly to the internet. Bind the host port to a private interface or firewall it to trusted networks, and use a VPN for remote access. If you put a reverse proxy in front of it, terminate TLS there and require authentication (for example Cloudflare Access, Authelia, or proxy basic auth) before forwarding requests. The `/config` directory holds the full inventory and backups and should be protected like any sensitive datastore; discovery tokens belong in the deployment environment, never in Git.

## Import from Portainer

Set `STACKMAP_PORTAINER_URL` to the HTTPS origin of the Portainer server to enable manual import. HTTPS uses normal system certificate and hostname validation and remains preferred. For a trusted private LAN only, HTTP is also accepted when every address resolved at startup and for each connection is RFC1918 IPv4 (`10.0.0.0/8`, `172.16.0.0/12`, or `192.168.0.0/16`). Mixed, public, loopback, link-local, metadata-service, CGNAT, multicast, unspecified, and IPv6 destinations are rejected. Hostname text alone is not trusted, redirects are not followed, and TLS verification cannot be disabled. HTTP exposes the API token and returned inventory data to observers on that LAN.

StackMap supports Docker environments exposed through the configured Portainer server, including local Docker environments that omit the optional container-engine label. Docker container summaries may describe unpublished ports by omitting `IP` and by omitting `PublicPort` or setting it to `null`; these remain container ports and do not create host-port mappings. Unsupported or non-Docker environments are not offered for import.

In the production UI, enter a Portainer API token, choose Docker environments, and build a preview. Review each container's host, network, ports, and bind mounts before importing. StackMap infers `Configuration`, `Metadata`, or `Media library` for bind mounts whose container paths provide a high-confidence signal. Ambiguous paths remain blank, and every purpose can be edited or cleared in the preview. Containers may be selected individually; stopped and paused containers remain unselected by default. **Select all services** explicitly selects every currently importable container, including stopped or paused containers, while clearing it deselects all services and a partial selection is shown as indeterminate. Containers already bound to a live StackMap service remain protected from accidental duplicate import and are not eligible for selection.

Choose a target host with each service's **Target host** control, or use **Set host for selected services** to update only the current selection. The bulk control offers only host choices valid for every selected service; existing StackMap hosts remain available, while a proposed Portainer host is available only to services discovered from its environment. StackMap recalculates host-port conflicts in the preview after either kind of host change.

All preview edits remain temporary until **Import selected** is explicitly acknowledged and confirmed. Confirmation creates only the selected new hosts and services in one SQLite transaction; it never updates, synchronizes, refreshes, overwrites, or deletes an existing service. Portainer API tokens remain only in short-lived server memory.

Deleting an imported StackMap service preserves its Portainer provenance. When that provenance no longer points to an existing service, the container becomes eligible for a later confirmed, create-only import instead of remaining permanently blocked. A successful re-import attaches the preserved provenance to the newly created service, so subsequent previews again protect it from accidental duplicate import. The public demo has no Portainer integration. Portable JSON backup schema version 1 remains unchanged; a successful full restore clears Portainer repeat-import metadata because restored inventory has no source bindings.

For disaster recovery or image rollback, use a cold filesystem backup: stop the container cleanly, copy
the complete `/config` directory, and then restart it. Copying only `stackmap.db` while StackMap is running
is not a supported backup because SQLite may also have active WAL and shared-memory files. Restore a cold
backup only while the container is stopped. The JSON backup is portable inventory data; unlike a cold
`/config` backup, it does not preserve installation metadata, migration history, or legacy migration
receipt metadata.

If the container does not become healthy after deployment, inspect its logs first. Permission errors mean
the host directory mounted at `/config` is not writable by container UID/GID `10001:10001`; correct the
host permissions rather than moving the database into the container. Unsupported migration errors mean
the image and database versions do not match; use a compatible image or the matching cold backup.

## Automatic Portainer sync

Continuous reconciliation is opt-in and disabled by default. Configure a least-privilege, read-only Portainer API token on the server:

```yaml
environment:
  - STACKMAP_PORTAINER_URL=https://portainer.example
  - STACKMAP_PORTAINER_TOKEN=...
  - STACKMAP_PORTAINER_SYNC_ENABLED=true
  - STACKMAP_PORTAINER_SYNC_INTERVAL_MS=300000   # optional, 1 minute to 24 hours
```

The token is used only by the server, is never returned to the browser, and is not the same as the token entered in the manual import flow. StackMap polls every five minutes by default and exposes a **Sync now** action plus last-sync, drift, and error status in the Portainer tab.

Sync is read-only toward Portainer and non-destructive toward StackMap. Container identity is the stable container name, so recreation updates the existing record rather than duplicating it. A field is refreshed only while it still matches the last observed value; manually edited values are preserved. Named volumes are not converted into invented bind paths, containers with no mounts produce no paths, and containers that disappear are reported as no longer observed but are never deleted or retired. If any environment cannot be discovered, the whole run fails and inventory is unchanged; failures back off exponentially up to one hour.

Per-service observations are persisted for matched containers and for legacy, unmatched, and manual records. The dashboard therefore distinguishes structural **Incomplete** records from **Unclassified** enrichment: a container with no published ports, no mounts, only named volumes, or host networking is not reported as incomplete, while an unknown exposure classification remains visible without being conflated with missing data. Named-volume presence is recorded as an observation and never turned into a bind path.

Version 1.5.0 adds database schema migration 5. The migration is forward-only: after upgrading, rollback requires the matching cold `/config` backup and the previous image. The public demo has no sync integration.

Observed facts are stored per service, so the dashboard distinguishes an empty port or mount list that is genuinely not applicable from one that has not been observed. Human classifications such as external exposure remain visible separately as **Unclassified** instead of being counted as structural incompleteness.

## Import from Docker

StackMap can also read a Docker Engine API directly, for operators who do not run Portainer. Targets are configured server-side with `STACKMAP_DOCKER_TARGETS`, a JSON array of objects with `id`, `name`, `url`, and an optional `token`:

```json
[
  { "id": "nas", "name": "NAS Docker", "url": "https://docker.nas.example:2376", "token": "optional-bearer-token" }
]
```

`url` must be an HTTPS origin, except that plain HTTP is accepted only for literal loopback (`127.0.0.1` or `::1`). No path, query, fragment, username, or password is allowed in the URL. StackMap does not mount the Docker socket and does not proxy arbitrary Docker requests: it calls only `/info`, `/version`, and `/containers/json?all=true` on each configured target, projects the response onto an allowlist of inventory fields, and never reads environment variables or labels. Tokens stay on the server and are never sent to the browser. A Docker target must expose those read-only endpoints for StackMap; restricting the endpoint further is the operator's responsibility.

In the production UI, open **Import services**, choose the Docker tab, select a configured target, and discover containers. The preview, conflict detection, host assignment, selection, acknowledgement, and create-only import behave the same as Portainer import. The public demo has no Docker integration.

### Automatic Docker sync

Continuous Docker reconciliation is separately opt-in and disabled by default. It uses the same server-side targets and restricted endpoints as Docker discovery:

```yaml
environment:
  - STACKMAP_DOCKER_TARGETS=[{"id":"nas","name":"NAS Docker","url":"https://docker.nas.example:2376"}]
  - STACKMAP_DOCKER_SYNC_ENABLED=true
  - STACKMAP_DOCKER_SYNC_INTERVAL_MS=300000   # optional, 1 minute to 24 hours
```

Each configured target reconciles independently under its own source identity, with per-target last-sync, drift, conflict and error status plus **Sync now** in the Docker tab. The same rules as Portainer sync apply: a field is refreshed only while it still matches the last observed value, manual edits win, sensitive mount sources and named volumes are not turned into paths, disappeared containers are reported but never deleted or retired, and a failed discovery leaves inventory unchanged and backs off exponentially up to one hour.

Docker and Portainer sources share one service when they observe the same container ID, so a rename or recreation does not create a duplicate record. Targets are independent: one unreachable target does not roll back another target's completed run, and stale or partial data is reported rather than presented as fresh. The public demo has no Docker sync integration.

## Import from Compose YAML

Paste a Compose file or upload one in the **Compose YAML** tab. Parsing happens on the server with a restricted YAML schema and never executes, interpolates, or fetches anything from the file. StackMap reads only service names, images, container names, ports, bind mounts, and networks. `environment`, `env_file`, `secrets`, `configs`, `labels`, `command`, and `entrypoint` are ignored, so credentials and secret values are never collected. Unresolved `${...}` values, port ranges, and named volumes are skipped with warnings.

Compose import is create-only and requires reviewing the preview and explicitly acknowledging the confirmation. It records the declared configuration, not live container state.

## Theme

Use the theme control in the header to choose **System**, **Light**, or **Dark**. In production the preference is stored in the browser and restored on later visits; the public demo applies the choice for the current page only and does not persist it.

## Build from Source

Portainer deployment from the published image is the primary installation method. Developers can build the production container locally:

The source repository is public and can be cloned without GitHub authentication:

```powershell
git clone https://github.com/Rare-Object-Labs/stackmap.git
cd stackmap
$env:STACKMAP_PORT = "127.0.0.1:8088"   # PowerShell; POSIX shells: export STACKMAP_PORT=127.0.0.1:8088
docker compose up -d --build
```

The repository Compose stack binds port `8088` and `./config` by default; the port binding defaults to
all host interfaces, so set `STACKMAP_PORT` to a loopback or private-LAN address for safe access. Set
`STACKMAP_CONFIG_DIR`, `STACKMAP_PORTAINER_URL`, `STACKMAP_DOCKER_TARGETS`, or `TZ` in the shell to
override the other values.

For local development (Vite and the Fastify server run together):

```powershell
npm ci
npm run dev
npm test
```

Additional validation commands are `npm run lint`, `npm run build`, `npm run test:e2e`,
`npm run build:demo`, and `npm run test:e2e:demo`. Install the Playwright Chromium browser with
`npx playwright install chromium` before the first end-to-end test run.

## Current Limitations

- Server-authoritative JSON backup and restore are implemented for exact-shape server backup schema version 1. Restore is manual and destructive, and requires preview plus explicit confirmation; it is not a raw SQLite database-file backup.
- Scheduled, cloud, incremental, partial, and merge backup or restore are not implemented.
- The legacy IndexedDB migration workflow is retired. Browser data remains untouched and must be recovered with a compatible older release or an existing JSON export if it was not migrated earlier.
- There are no user accounts or cloud synchronization.
- StackMap never mounts the Docker socket or manages containers. Its optional Portainer and Docker Engine integrations perform only user-initiated, read-only discovery followed by explicit create-only import, and the Docker integration calls only a fixed set of inventory endpoints.
- There is no container monitoring or automatic import. Background refresh exists only as the opt-in, read-only Portainer and Docker reconciliation described above.
- Portainer and Docker reconciliation are opt-in, read-only, and never delete or retire a StackMap service; Portainer requires a server-side token.
- SSH, Podman, Proxmox, and Kubernetes discovery are not implemented.
- Compose import records declared configuration only; it does not deploy, validate, or reconcile a live stack.
- Markdown export is not available yet.
- Docker Compose skeleton export is not available yet.
- Published container images are currently validated for Linux/amd64 only; ARM64 support is not yet validated.

## Development and Contributing

StackMap uses React, TypeScript, Vite, Fastify, better-sqlite3, Vitest, Testing Library, and Playwright. Preserve strict TypeScript checks and run lint, tests, the production build, and relevant end-to-end tests before submitting a change.

Bug reports are welcome through the repository's [Bug Report issue template](https://github.com/Rare-Object-Labs/stackmap/issues/new?template=bug_report.md). StackMap is self-hosted, and support, fixes, and response times are not guaranteed.

More technical context is available in [architecture](docs/architecture.md),
[product documentation](docs/product.md), [architecture decisions](docs/decisions.md),
[deployment and operations](docs/deployment-and-operations.md), and
[release notes](docs/release-notes.md).

## License

StackMap is licensed under the [MIT License](LICENSE).
