# Architecture Decisions

Record durable technical choices here so future contributors understand their context and tradeoffs.

## ADR-001: React with TypeScript and Vite

**Status:** Accepted

**Context:** `StackMap` needs a lightweight, reusable frontend foundation.

**Decision:** Use React for the user interface, TypeScript for static checks, and Vite for development and production builds.

**Consequences:** The frontend retains a fast local workflow. Product-specific persistence and deployment
are defined by ADR-006 and ADR-008.

## ADR-002: Frontend-only starter

**Status:** Superseded by ADR-006

**Context:** The template must remain reusable across applications with different infrastructure needs.

**Decision:** Do not include a backend, authentication, payments, external APIs, or app-specific features.

**Consequences:** This described the original starter only. StackMap now includes the Fastify/SQLite
backend approved in ADR-006; authentication, payments, telemetry, and external services remain excluded.

## ADR-003: Standard POC deployment foundation

**Status:** Accepted

**Context:** Applications created from the starter need a consistent proof-of-concept publishing convention without coupling application code to deployment providers.

**Decision:** Use GitHub for source control and Cloudflare for the isolated public demo and DNS under
`stackmap.rareobjectlabs.app`. The production product is distributed as the self-hosted container, not
as the Cloudflare Pages site.

**Consequences:** The public URL is predictable, but it must never imply durable production hosting.
DNS and Pages project configuration remain external operational concerns; the repository contains a
separate static demo build and deployment automation but no persistent Cloudflare application services.

## ADR-004: MVP Data Model

**Status:** Accepted

### Record Types

The MVP should use these primary record types:

#### Service

Represents a self-hosted application or planned service.

Fields:

- id
- name
- containerName
- dockerImage
- description
- applicationUrl
- status
- hostId
- internalUrl
- ports
- paths
- network
- exposure
- dependencyIds
- notes
- createdAt
- updatedAt

#### Host

Represents the device, server, VM, NAS, or other system where services run.

Fields:

- id
- name
- type
- ipAddress
- operatingSystem
- notes
- createdAt
- updatedAt

### Field Behavior

- Only service name is required when creating a service.
- Container name, Docker image, description, and application URL are optional.
- Application URL represents the address opened by a user; internalUrl remains the internal hostname or IP.
- Host assignment is optional.
- A service may use multiple ports.
- A service may have zero or more path mappings. Each mapping has a stable ID, host path, container path, purpose, and read-only flag.
- A service may depend on multiple other services.
- Incomplete records are valid.
- Planned, paused, and retired services remain visible unless filtered out.
- Retiring a service is preferred over deleting it when historical context may matter.

### Enumerated Values

Service status:

- active
- planned
- paused
- retired

Exposure:

- local
- vpn
- reverse-proxy
- public
- unknown

Host type:

- physical
- virtual-machine
- container-host
- nas
- other
- unknown

### Ports

Each service port entry should support:

- hostPort
- containerPort
- protocol
- description

Protocol values:

- tcp
- udp
- both
- unknown

### Historical local data versioning

- The original browser-local dataset used schema versions and IndexedDB migrations.
- JSON application-data conversion for schema versions 1 through 3 remains retained compatibility code.
- Current server restore accepts only exact-shape server backup schema version 1 and validates it before replacement.
- IndexedDB access and browser migration are retired under ADR-007; SQLite schema migrations are separate and forward-only.

### Deletion Behavior

- Services may be permanently deleted only after confirmation.
- Retired services remain stored.
- Hosts cannot be deleted while services reference them unless the user first reassigns or removes those references.

### Rationale

This model keeps the MVP simple while still supporting duplicate-port detection, filtering, dependencies, incomplete records, and future migration.

Non-retired services with matching trimmed, case-insensitive container names on the same host are flagged as conflicts. Blank names, unassigned services, cross-host matches, and retired services are ignored.

Path warnings identify incomplete host/container pairs, mixed absolute and relative host or container styles, and missing purposes containing `config`. Path normalization and cross-service shared-path checks remain out of scope.

### Derived Port Map

The Port Map is derived rather than persisted, so service ports retain one source of truth and no database migration is required. Assignments are grouped by host, with hostless services in an Unassigned host group; valid host ports sort numerically before incomplete entries. Search covers service name, container name, Docker image, host name, host port, container port, and protocol. The host filter and edit-from-map workflow remain local UI state.

Conflict relationships reuse the existing rules: matching host ports conflict only on the same assigned host when protocols overlap; `both` overlaps TCP and UDP, while `unknown` overlaps only `unknown`. The existing policy includes retired services. The displayed count is explicitly the number of affected assignments. Network/protocol filters, recommendations, and automated reassignment remain out of scope.

### Derived Path Map

The Path Map is a non-persistent projection of generalized path mappings. It groups first by assigned host, with hostless services under Unassigned host, and then by host paths compared after trimming and case folding. The original stored value remains visible. Blank host paths remain in a labeled incomplete group. Search covers service and container identity, host, both paths, purpose, and read-only or writable access; filtering is by host.

A non-empty host path is informationally shared only when more than one distinct service uses it on the same assigned host. Same-service duplicates and identical paths on different hosts do not qualify, and displayed service names are deduplicated. Retired services remain included, consistent with current port-conflict and path-warning behavior. Existing mapping-pair, mixed-style, and missing-configuration warnings are reused. Path correction, rewriting, cross-service consistency errors, and graphical topology remain out of scope, and no schema migration is required.

## ADR-005: Stateless self-hosted container

**Status:** Superseded by ADR-006

**Context:** Homelab users need an image-based Portainer deployment that does not require cloning or building the repository, while StackMap remains a frontend-only local-first application.

**Decision:** Publish the compiled Vite application as `ghcr.io/rare-object-labs/stackmap` in a non-root nginx container on port `8080`. Support Portainer through a copy-and-paste Stack definition and developers through a repository `compose.yaml`. Keep the root filesystem read-only with only nginx's `/tmp` runtime path writable. Do not add an application-data volume, backend, or server-side database. Inventory remains in browser IndexedDB and JSON export remains the backup mechanism.

**Consequences:** Container recreation and image upgrades at an unchanged URL normally preserve browser-local inventory, but Docker volumes cannot back it up. Each browser and origin has independent data; changing hostname, IP address, protocol, or port may show an empty inventory. Reverse proxies terminate TLS and must preserve a stable canonical URL. GHCR publishing is independent of the existing Cloudflare Pages deployment.

## ADR-006: Durable self-hosted SQLite application

**Status:** Accepted

**Date:** 2026-08-03

**Context:** StackMap is intended to behave like a durable self-hosted Docker application. The browser-origin storage selected by ADR-005 does not support normal Docker and NAS backups, shared multi-browser or multi-device access, resilience to browser-data clearing or URL changes, reliable long-term operation, or the expected `/config` volume model.

**Decision:** Move StackMap to a Node.js and TypeScript server using Fastify and SQLite at `/config/stackmap.db`. Keep a single-container self-hosted deployment, with browser clients using a same-origin API. Retain the React frontend. Retain IndexedDB temporarily only as the source for an explicit legacy migration; it will not remain a normal primary datastore after the coordinated cutover.

**Consequences:** A backend and persistent application-data bind mount are required. Cloudflare Pages can no longer represent the full production product. Database migrations, bind-mount permissions, backup procedures, and upgrade compatibility become product responsibilities. The React UI and most domain behavior can remain. Existing IndexedDB users require an explicit, data-safe migration path.

## ADR-007: Retire the legacy IndexedDB migration boundary

**Status:** Accepted

**Date:** 2026-08-05

**Context:** Task 6 provided a temporary, explicit migration path from exact legacy browser schema version 3 into an empty SQLite inventory. Task 7 ends that compatibility window after SQLite became the sole production-authoritative datastore.

**Decision:** Remove all IndexedDB and Dexie application access, the browser migration user interface, and the legacy migration API. Do not delete or modify browser data. Keep database migration 3 and its receipt table unchanged so databases produced during Task 6 continue to open normally. Preserve server backup and restore and JSON import compatibility.

**Consequences:** StackMap starts directly from the same-origin HTTP API and SQLite regardless of browser-local data. Operators who did not complete migration must recover legacy data with a compatible older release or an existing JSON export. Completed Task 6 data remains authoritative and usable, but no new browser migration can be initiated by the current application.

## ADR-008: Isolated public demo runtime

**Status:** Accepted

**Date:** 2026-08-11

**Context:** Cloudflare Pages cannot run the self-hosted Node.js/SQLite product, but a public demonstration
is useful when it cannot receive, expose, or persist visitor inventory.

**Decision:** Build a separate static Cloudflare Pages artifact that selects an in-memory repository at
build time and loads bundled sample data. Demo edits last only for the current page session and reset on
refresh. Clearly label demo mode and omit server backup/restore controls. The demo must not access the
production API, SQLite, IndexedDB, Web Storage, or user-data upload. Keep the normal build statically
bound to the same-origin HTTP repository and SQLite server.

**Consequences:** The Pages site is safe for exploration but cannot be used as a persistent StackMap
installation. Production remains the self-hosted container. Separate build, artifact, unit, and browser
checks guard the boundary, and no fallback or synchronization path exists between the two runtimes.

## ADR-009: Manual create-only Portainer import

**Status:** Accepted

**Context:** Operators need to seed StackMap from Portainer without granting Docker socket access or making Portainer an inventory authority.

**Decision:** Configure one Portainer origin server-side. HTTPS remains the default and preferred behavior, using normal system certificate and hostname validation. Allow HTTP only when startup resolution and the lookup used by every actual connection return exclusively RFC1918 IPv4 in `10.0.0.0/8`, `172.16.0.0/12`, or `192.168.0.0/16`; pin each HTTP socket to the address set validated for that request while preserving the configured hostname. Reject public or other non-RFC1918 HTTP, mixed/IPv6 resolution, redirects, arbitrary outbound destinations, and any TLS-verification bypass. Keep user-supplied API tokens only in short-lived server memory and use only the approved read-only GET endpoints. Require discovery, preview, explicit selection, acknowledgement, and an expected inventory revision before one atomic SQLite import. Store only non-secret origin, environment, container, and target binding metadata. Never update or synchronize existing services.

**Consequences:** SQLite remains authoritative. Already-bound containers are skipped by default, stale or reused previews fail closed, and full restore clears bindings while portable backup schema version 1 remains unchanged. There is no polling, background refresh, automatic import, Docker socket access, or public-demo integration.

## ADR-010: Restricted Docker and Compose discovery alongside Portainer

**Status:** Accepted

**Context:** Users without Portainer, or who do not want to export and import backups, need other ways to seed StackMap. Raw Docker access is privileged even with TLS or a read-only socket bind, and Compose files commonly contain secrets.

**Decision:** Keep Portainer import and add two server-mediated sources. Docker targets are configured by the operator with `STACKMAP_DOCKER_TARGETS`; URLs must be HTTPS unless literal loopback, and tokens stay server-side. A Docker client requests only `/info`, `/version`, and `/containers/json?all=true`, rejects redirects, and projects responses onto an explicit inventory allowlist, never reading environment variables or labels. It reuses the existing preview, binding, conflict, and create-only confirmation service. Compose YAML is parsed server-side with strict, unique-key, core-schema YAML, bounded aliases and size, and an explicit field allowlist; `environment`, `env_file`, `secrets`, `configs`, `labels`, `command`, and `entrypoint` are ignored, and nothing is executed, interpolated, or fetched. Confirmation re-validates shape, immutable fields, hosts, networks, port subsets, purpose-only path edits, duplicates, and revision before one atomic import.

**Consequences:** SQLite remains authoritative and existing services are never updated. There is no Docker socket mount, generic Docker proxy, client-supplied URL or path, secret collection, polling, background refresh, automatic import, or public-demo integration. Compose import records declared configuration rather than live state, and SSH, Podman, Proxmox, and Kubernetes remain unimplemented.

## ADR-011: Theme preference with demo isolation

**Status:** Accepted

**Context:** Users requested light and dark appearance without weakening the public demo's no-persistence boundary.

**Decision:** Resolve a light, dark, or system preference in the frontend, apply it through CSS custom properties, and persist the choice only in production browser storage. While the preference is `system`, follow `prefers-color-scheme` changes. In the static demo, keep the preference in memory for the current page session only.

**Consequences:** The production theme survives visits; the demo can switch appearance but resets on refresh and continues to avoid browser-storage persistence.

## ADR-012: Opt-in read-only Portainer reconciliation

**Status:** Accepted

**Context:** Users want their inventory to stay current when Portainer changes, without running another importer or exposing credentials to the browser. Automatic reconciliation can also overwrite hand-curated data or delete records when discovery is incomplete.

**Decision:** Add disabled-by-default reconciliation driven by a server-side, least-privilege Portainer token. Complete all environment discovery before applying one transactional plan; any failure changes no inventory. Identify a container by normalized name rather than container ID so recreation keeps one record. Store the last observed snapshot per service and refresh a field only while the current value still equals it; fill empty fields and new ports/paths, but never remove items, delete services, or set `retired`. Skip named volumes and sensitive mount sources, and represent no-mount containers with no paths. Persist per-service observations (container presence, ports/mounts/network applicability, and sync/manual/legacy source) so completeness can distinguish observed not-applicable facts from unknown ones and from manual or legacy records; keep human classifications such as exposure visible as a separate Unclassified state rather than counting them as structural incompleteness. Record failures with exponential backoff and expose only status through the API. Poll every five minutes by default, configurable from one minute to 24 hours, with a manual Sync now action. Add migration 5 for reconciliation state, gated for production deployment.

**Consequences:** Inventory becomes current without credential exposure or Docker socket access. Manual edits win over observed values, disappeared containers are reported but retained, and partial discovery is safe. A forward-only schema migration means rollback requires a matching cold backup and the previous image. The demo build remains isolated. Observations are persisted per service, including legacy, unmatched, and manual records, so the dashboard can distinguish a structural `Incomplete` record from an `Unclassified` enrichment field. Named volumes and no-mount containers are explicit observations rather than invented bind paths.

## ADR-013: Continuous opt-in Docker reconciliation

**Status:** Accepted

**Context:** Docker discovery was create-only, so operators of direct Docker targets had no way to keep inventory current the way Portainer users do. Duplicating a second reconciliation implementation would risk divergent ownership, identity, and failure behavior.

**Decision:** Reuse the provider-neutral reconciliation engine from ADR-012 for Docker targets. Configure each target through the existing `STACKMAP_DOCKER_TARGETS` and enable continuous sync with `STACKMAP_DOCKER_SYNC_ENABLED` (default false) and a bounded `STACKMAP_DOCKER_SYNC_INTERVAL_MS`. Each target runs independently under origin `docker:<target id>`, using the same restricted Docker client (`/info`, `/version`, `/containers/json?all=true`), explicit response allowlist, transactional apply, manual-field ownership, sensitive-mount exclusion, exponential backoff, and no delete or retire behavior. A target failure changes no inventory and does not roll back another target. Cross-source identity resolves a container to an existing service through its engine-global container ID, so Docker and Portainer reconcile one record after a rename or recreation; normalized name and host matching remain the fallback.

**Consequences:** Docker and Portainer share one correctness model and one set of tests. Each target adds a read-only poller and its own persisted status. There is still no Docker socket, generic proxy, automatic import, or public-demo integration, and exposure remains a human classification. Unreachable or partial targets are reported per source with freshness and backoff rather than silently treated as current.

## New decision template

Copy this section for future decisions:

```text
## ADR-NNN: Decision title

Status:
Context:
Decision:
Consequences:
```
