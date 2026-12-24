# Deployment and Operations

## Production boundary

StackMap production is one self-hosted Linux container running one non-root Node.js 24/Fastify process.
It serves the React frontend and same-origin `/api/v1` routes, with SQLite authoritative at
`/config/stackmap.db`. Persist the complete `/config` directory on the host. The Cloudflare Pages site is
an in-memory public demo and is not a production deployment option.

The published image target is `ghcr.io/rare-object-labs/stackmap`. Confirm the requested tag exists and the
package is public before deployment. Current automated image validation covers Linux/amd64; ARM64 is not
yet validated.

### Access boundary and authentication

StackMap has no built-in user accounts or authentication. Treat its UI and API as trusted-network services:

- Never publish StackMap directly to the internet. Bind the host port to a private interface or firewall it to trusted networks, and use a VPN (for example Tailscale or WireGuard) for remote access.
- If a reverse proxy is used, terminate TLS there and require authentication (for example Cloudflare Access, Authelia, or proxy basic auth) before forwarding to StackMap.
- `/config` contains the authoritative inventory, reconciliation state, and portable backups. Protect it like any other sensitive application datastore.
- Portainer and Docker tokens stay server-side but grant read access to infrastructure metadata. Provide them through the deployment environment, never through Git or the browser.

## Portainer deployment

Use the image-based Stack in the README. Replace `/path/to/stackmap/config` with an existing persistent
host directory that the container identity `10001:10001` can write. Preserve the `/config` mount across
all updates and recreations. The container listens on port `8080`; the example publishes it on the loopback
address as host port `8088` (`127.0.0.1:8088`). Bind a private LAN address or use a tunnel for remote access,
per [Access boundary and authentication](#access-boundary-and-authentication).

To enable manual Portainer import, set `STACKMAP_PORTAINER_URL` to the Portainer origin and recreate StackMap. HTTPS is preferred and always uses normal system certificate and hostname validation. HTTP is allowed only on a trusted private LAN when every DNS result at startup and every actual connection is IPv4 in `10.0.0.0/8`, `172.16.0.0/12`, or `192.168.0.0/16`. StackMap rejects mixed/private-public DNS, IPv6, loopback, link-local and metadata-service, multicast, unspecified, CGNAT, public, and every other non-RFC1918 HTTP destination. It pins each HTTP connection to the address set validated for that request while preserving the configured hostname, and it never follows redirects.

Users provide the API token only when starting discovery; it is never persisted. Leave the setting absent to disable all production Portainer routes and UI. There is no insecure-TLS option. Cleartext HTTP exposes the token and returned inventory data to anyone able to observe that LAN, so use HTTPS whenever practical.

After deployment, wait for the health check and open `http://127.0.0.1:8088` on the Docker host. If the
container does not become healthy, inspect its logs before changing files or mounts:

```powershell
docker logs stackmap
docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' stackmap
```

Permission or read-only errors mean the host directory mounted at `/config` is not writable by
`10001:10001`. Correct host ownership or permissions; do not move the database into the ephemeral
container filesystem.

## Source deployment

The repository Compose file builds the local image, binds `./config` by default, and publishes the
container on all host interfaces at port `8088` (`${STACKMAP_PORT:-8088}:8080`). For anything beyond
local development, bind explicitly to a loopback or private-LAN address and follow
[Access boundary and authentication](#access-boundary-and-authentication).

```powershell
git clone https://github.com/Rare-Object-Labs/stackmap.git
cd stackmap
$env:STACKMAP_PORT = "127.0.0.1:8088"   # PowerShell; POSIX shells: export STACKMAP_PORT=127.0.0.1:8088
docker compose up --detach --build
docker compose ps
```

Set `STACKMAP_PORT` to the full host binding to restrict it: `STACKMAP_PORT=127.0.0.1:8088` keeps
StackMap reachable only on the host (combine with an SSH tunnel for remote access), while
`STACKMAP_PORT=192.168.1.10:8088` binds a trusted LAN address. A bare port such as `STACKMAP_PORT=8088`
binds all host interfaces. Set `STACKMAP_CONFIG_DIR` or `TZ` to override the other defaults. The helper
`./scripts/stackmap-docker.ps1` performs the same build/start flow and waits for health.

## Portable JSON backup and restore

Use **Download server backup** for a portable export of complete inventory. Server backup schema version
1 contains hosts, services, ordered ports and paths, dependency IDs, source IDs and timestamps, and
informational source metadata. It does not contain SQLite migration history, the target installation
identity, filesystem state, or legacy migration receipts.

Restore is manual, destructive, and replace-only. Preview validates the complete file without mutation;
confirmation requires explicit acknowledgement and the inventory revision observed during preview. A
stale, malformed, duplicate, referentially invalid, or unsupported backup fails closed. Successful restore
replaces the inventory atomically and advances the target inventory revision once. Merge, partial,
scheduled, incremental, and cloud restore are not supported.

Portainer provenance is operational SQLite metadata and is intentionally absent from portable JSON backups. A successful full restore clears it transactionally; a failed restore preserves it.

## Cloudflare route snapshot reconciliation

StackMap can reconcile a verified Cloudflare route snapshot supplied by the operator. It never calls Cloudflare and never accepts a Cloudflare credential; Access policy configuration is reported, but enforcement is always unknown because configuration is not proof that a policy is applied.

A snapshot is JSON:

```json
{
  "accountId": "optional-account-id",
  "source": "verified-export",
  "capturedAt": "2026-12-17T00:00:00Z",
  "routes": [
    { "hostname": "app.example.test", "originHost": "192.0.2.10", "originPort": 8080, "accessConfigured": true }
  ]
}
```

`capturedAt` must include an explicit timezone and the snapshot must be less than 24 hours old when applied. A route matches only when its origin host equals exactly one host and its origin port equals exactly one published service port on that host. A hostname that maps to several origins is reported as ambiguous and never gets an automatic URL. Access enforcement is never inferred.

Preview and apply from the repository checkout:

```powershell
node scripts/cloudflare-snapshot.mjs preview ./cloudflare-routes.json http://127.0.0.1:8088
node scripts/cloudflare-snapshot.mjs apply <previewToken> <expectedInventoryRevision> http://127.0.0.1:8088
```

Apply requires the token and inventory revision from the preview, rechecks freshness and each service revision, and writes only blank application URLs and `unknown` exposure (set to `reverse-proxy`, never `public`). Existing values are preserved. A stale snapshot, stale preview, or concurrent edit fails closed without partial writes. Provenance is returned with the result and is not persisted.

## Docker sync operation

Direct Docker targets come from `STACKMAP_DOCKER_TARGETS`; continuous reconciliation is a separate opt-in:

```bash
STACKMAP_DOCKER_TARGETS='[{"id":"nas","name":"NAS Docker","url":"https://docker.nas.example:2376"}]'
STACKMAP_DOCKER_SYNC_ENABLED=true
STACKMAP_DOCKER_SYNC_INTERVAL_MS=300000   # optional, 1 minute to 24 hours
```

Each target polls independently and exposes status at `GET /api/v1/docker/sync/status`; `POST /api/v1/docker/sync` with `{"targetId":"<id>"}` runs one immediately. A target must expose only the read-only `/info`, `/version`, and `/containers/json?all=true` endpoints. Plain HTTP is accepted only for literal loopback; use HTTPS for remote engines.

Troubleshooting:

- `DOCKER_AUTH_FAILED`: the target rejected the configured bearer token.
- `DOCKER_UNREACHABLE` / `DOCKER_UPSTREAM_ERROR`: check network reachability and that the endpoint is the Docker Engine API, not a proxy that redirects.
- `DOCKER_INVALID_RESPONSE` / `DOCKER_RESPONSE_TOO_LARGE`: the target returned non-JSON or more than 10 MiB.
- Repeated failures back off exponentially up to one hour; the next attempt time is shown in the Docker tab. Successful discovery resets the backoff.

A failed target run changes no inventory. Manual fields are preserved, sensitive mount sources and named volumes are skipped, and disappeared containers are reported but never deleted or retired. Rolling back the application image does not require a database change: Docker sync uses the existing reconciliation tables from migration 5, so a cold `/config` backup plus the previous image remains the rollback path.

## Cold `/config` backup and recovery

For disaster recovery and image rollback, back up the full stopped `/config` directory:

1. Stop the container cleanly and wait for exit.
2. Copy the complete host directory mounted at `/config`, including SQLite WAL or shared-memory files if
   present.
3. Restart the container.

Do not copy only a live `stackmap.db`; that is not a supported consistent backup boundary. To recover,
stop the container, restore the complete matching `/config` backup, verify ownership for `10001:10001`,
then start the compatible image and wait for health.

## Upgrade and rollback

Before an upgrade, download a JSON backup and create a cold `/config` backup. Pull the intended image,
recreate the container without changing the mount, wait for health, then verify inventory from the UI.
Database migrations run forward, transactionally, at startup. Unknown migration versions cause startup
to fail without serving or rewriting inventory.

Rollback is not a reverse database migration. An older image can start only if it recognizes the current
schema; otherwise restore the cold `/config` backup made for that image before starting it. Never force an
older image against an unsupported database.

## Legacy browser data

Current StackMap does not enumerate, read, write, migrate, synchronize, or delete IndexedDB. Data that
was migrated previously is ordinary SQLite inventory. Unmigrated browser data requires a compatible older
release or an existing JSON export; there is no current in-place legacy migration endpoint.

## Public demo operation

The demo is built with `npm run build:demo` into `dist-demo` and tested with
`npm run test:e2e:demo`. Direct upload uses:

```powershell
npx wrangler pages deploy dist-demo --project-name=stackmap --branch=main
```

The repository workflow and `scripts/deploy-cloudflare.ps1` require `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN`. They validate the demo before upload. The artifact includes `public-demo/_redirects`
for SPA routing and contains no production API, SQLite, IndexedDB, or Web Storage runtime. Do not add
Pages Functions, bindings, remote storage, or user-data upload without a separately approved architecture
change.

The command follows Cloudflare Pages
[Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) guidance. The live
public demo hostname is `https://stackmap.rareobjectlabs.app`; after any separately approved deployment,
verify that its TLS endpoint is healthy and the session-only demo banner remains visible.
