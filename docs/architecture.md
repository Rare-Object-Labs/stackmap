# Architecture

## Current implementation

StackMap runs as a React, TypeScript, and Vite single-page application served by a Node.js 24/Fastify 5 process. The frontend uses a typed same-origin HTTP repository, and SQLite at `/config/stackmap.db` is authoritative for all normal inventory reads and writes. Multiple browsers share the same server inventory.

Server-authoritative export and restore use exact-shape server backup schema version 1. The retained
legacy JSON conversion library still understands application data schema versions 1 through 3, but the
current production restore endpoint accepts only server backup schema version 1. The retired legacy
browser boundary is no longer accessed, and browser data is neither read nor modified.

## Approved target architecture

StackMap is a self-hosted Docker web application retaining the React, TypeScript, and Vite frontend. A Node.js 24 LTS and TypeScript server using Fastify 5 serves a same-origin API and the compiled frontend. SQLite, accessed with better-sqlite3, is the durable primary datastore at `/config/stackmap.db`.

The production deployment remains one non-root container and one process. A `/config` bind mount is required so inventory survives container recreation and can participate in normal Docker or NAS backup procedures.

IndexedDB is retired legacy storage only. The application does not enumerate, open, read, write, migrate, synchronize, or delete browser databases. Previously completed migrations remain ordinary SQLite inventory, and their schema-3 receipt rows remain compatible metadata.

JSON export remains a portable backup format. The application does not require an external database, cloud service, account system, telemetry, or Docker socket access.

Manual Portainer import is server-mediated and read-only toward Portainer. Discovery and credentials are volatile; explicit confirmation inserts selected new inventory records and non-secret origin/environment/container bindings in one SQLite transaction. SQLite remains authoritative. Bindings support repeat-import detection and are excluded from portable backup schema version 1; successful full restore clears them transactionally.

Portainer origins normally use HTTPS with system certificate and hostname validation. Cleartext HTTP is a narrowly bounded private-LAN exception: startup resolution and each connection-time lookup must return exclusively RFC1918 IPv4, and the socket is pinned to an address from that per-request validated set while retaining the configured hostname. Any mixed, IPv6, loopback, link-local, metadata-service, multicast, unspecified, CGNAT, public, or other non-RFC1918 result fails closed before a credential-bearing request is created. Redirects and insecure TLS are not supported.

Docker Engine discovery is also server-mediated and inventory-only. Operators configure targets with `STACKMAP_DOCKER_TARGETS`; each target URL must be HTTPS unless it is literal loopback, and optional bearer tokens remain server-side. A per-target `DockerEngineClient` implements the same `PreviewClient` interface as the Portainer client, so Docker previews reuse the established preview TTL, expected-revision, binding, conflict, and create-only confirmation logic. The client requests only `/info`, `/version`, and `/containers/json?all=true`, rejects redirects, validates response content type and size, and projects the payload onto an explicit allowlist of host, container, port, mount, and network fields. Environment variables, labels, and other unused fields are never read. There is no Docker socket mount, generic proxy, or client-supplied URL or path.

Compose YAML import parses text on the server with the `yaml` library in core schema with strict, unique-key parsing, an alias bound, a 512 KiB limit, and at most 200 services. It reads only an allowlist of service fields; `environment`, `env_file`, `secrets`, `configs`, `labels`, `command`, and `entrypoint` are ignored, and no value is executed, interpolated, or fetched. Preview is host-scoped and non-mutating, and confirmation validates exact candidate shape, immutable fields, offered hosts and networks, exact port subsets, purpose-only path edits, and stale or duplicate conditions before one create-only SQLite transaction.

Themes are resolved in the frontend as light, dark, or system. Production persists the preference in browser storage and follows system changes while the preference is `system`. The static demo keeps the preference in memory only, preserving its no-persistence isolation.

Portainer reconciliation is opt-in and server-mediated. A least-privilege token is read from server configuration and never reaches the browser. Discovery completes for every environment before a single SQLite transaction applies a plan, so a partial or failed discovery changes no inventory. Stable identity is the normalized container name; container recreation updates the same service through reconciliation records while the old container binding remains provenance. Per-service observed snapshots distinguish StackMap-written values from manual edits: a value is refreshed only when it still matches the last observed value. New ports, mounts, and purposes are filled only when absent, and no service or path is ever removed or retired. Named volumes are skipped rather than converted to bind paths, no-mount containers produce no paths, and sensitive mount sources are excluded. Failures are recorded with exponential backoff, and the 5-minute default interval plus a manual Sync now action are exposed through status-only API routes.

A `service_observations` table persists whether a container is present and whether its ports, mounts, and networks are observed, not applicable, or unknown. Records that are unmatched, legacy, or manual receive explicit unknown or manual observations instead of being silently omitted. Structural completeness (`Incomplete`) is separate from enrichment classification (`Unclassified`), so absence of an optional internal URL or an exposure decision stays visible without being treated as missing infrastructure facts. Per-service observations persist container presence, whether ports/mounts/network were observed or not applicable, and whether the record came from sync, manual import, or legacy data. Completeness therefore distinguishes structural gaps from enrichment that needs human classification, such as unknown exposure, instead of requiring every service to have a configuration bind path or port.

## Data and application behavior

The existing host, service, port, path, dependency, validation, deletion, search, filter, Port Map, and Path Map behavior remains unless an approved migration task explicitly changes it. Derived maps remain projections of the authoritative inventory rather than separately persisted datasets.

Database migrations must be transactional and fail closed. Data migration and restore operations must preserve IDs and timestamps, validate input, and protect existing data through explicit confirmation and rollback behavior.

Production upgrade validation confirms that databases migrate forward in place while preserving
installation identity and inventory. Unknown migration versions fail startup without serving or changing
inventory. Rollback is therefore an image-and-database compatibility operation, not a reverse migration:
an older image requires a schema it recognizes or a matching cold backup of the complete stopped
`/config` directory. A live copy of only `stackmap.db` is not an operationally supported backup boundary.

## Hosting

The final production product is the self-hosted Node.js application with durable `/config` storage. Cloudflare Pages cannot host that full product. The separate Cloudflare Pages build statically selects an in-memory repository with bundled sample data, session-only edits, and a clear demo banner. Its build artifact excludes the production HTTP repository, SQLite paths and dependencies, IndexedDB, and browser-storage persistence. Refreshing the page creates a new repository from the bundled data.

The normal production build statically selects the same-origin HTTP repository and server backup client. The demo build does not change or provide a fallback for that self-hosted runtime.

The live public demo is `https://stackmap.rareobjectlabs.app`, and the source repository is
`https://github.com/Rare-Object-Labs/stackmap`. The live site remains the isolated static demo described above,
not a production StackMap deployment.

## Testing

Use Vitest and Testing Library for unit and component behavior, Playwright for critical browser workflows,
and `npm run build` for production build validation. The separate demo boundary is validated with
`npm run build:demo` and `npm run test:e2e:demo`; the build includes a static artifact scan for forbidden
production and persistence paths. Tasks involving the Node runtime, better-sqlite3, container image,
`/config`, persistence, health, permissions, shutdown, or upgrades also require relevant native and
Docker validation at the time those capabilities are introduced.

## Constraints

- Keep data access separate from UI components.
- Preserve backward compatibility where required by the active task.
- Validate imports rather than trusting uploaded JSON.
- Do not store credentials or secrets in client code.
- Do not add authentication, external persistence, telemetry, or Docker socket access without explicit approval.
- Do not access or delete retired browser IndexedDB data.
# Server backup format

Task 5 defines server backup schema version `1`. A backup is JSON with the exact top-level keys
`schemaVersion`, `metadata`, `hosts`, and `services`. Metadata has the exact keys `exportedAt`,
`sourceInstallationId`, `sourceInventoryRevision`, and `applicationVersion`; all are informational.
Hosts and services use the complete production API record shape, including source record revisions,
IDs, timestamps, ordered ports, ordered paths, and ordered dependency IDs. Source record revisions are
not restored: hosts and services start at revision 1. The source installation and inventory revision
never replace target metadata.

Only schema version 1 is supported. Unknown fields, older versions, and future versions fail closed.
Adding a version requires an explicit parser and immutable conversion to the current validated model.
Restore uses non-mutating preview followed by an opaque, single-use, five-minute token and the target
revision observed at preview. Confirmation replaces the complete inventory in one SQLite transaction,
then advances the target inventory revision exactly once. The target installation identity, database
creation time, migrations, pragmas, WAL state, path, and filesystem state are outside the backup format.
Preview tokens and their validated backups are held in memory per application instance. At most eight
unused previews may be active, limiting retained upload data to a conservative bound for a self-hosted
single-process deployment. Expired and consumed previews free capacity; process restart invalidates all
previews. A capacity-full server rejects new previews safely instead of evicting one under review.

## Retired legacy browser migration

Database schema migration 3 and its singleton `legacy_migration_receipt` table remain unchanged for
compatibility with databases that completed the Task 6 migration. Receipt metadata remains excluded from
Task 5 server backups and does not affect normal inventory reads, writes, backup, or restore.

The browser reader, Dexie dependency, migration interface, and migration API are retired. Current
application code never accesses or deletes IndexedDB. Existing SQLite records imported during Task 6
remain authoritative and keep their IDs and timestamps; no current endpoint can initiate another legacy
migration or alter its receipt.
