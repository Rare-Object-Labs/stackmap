# Changelog

## Unreleased

## 1.6.0

### Added

- Continuous, opt-in reconciliation for operator-configured Docker targets, reusing the restricted Docker client (`/info`, `/version`, `/containers/json?all=true`) with no Docker socket or generic proxy. Per-target status, freshness, failures and backoff, and **Sync now**; configured with `STACKMAP_DOCKER_SYNC_ENABLED` and `STACKMAP_DOCKER_SYNC_INTERVAL_MS`.
- Cross-source container identity: Docker and Portainer sources resolve one service by engine container ID. Conflicting mappings fail closed, adoption requires the same verified host, and name identity is host-scoped.

### Changed

- Reconciliation uses per-source applied provenance for scalar fields, port and path rows, and dependency edges. Matching a manual value never transfers ownership; only the source that applied a row or edge can update or remove it, and original annotations are preserved in fingerprints.
- Absence is asserted only after a complete successful environment discovery by the latest observer, and only when every other source explicitly reports missing. A failed, partial or unavailable source is unknown, never absence.

## 1.5.3

### Added

- Opt-in reconciliation of an operator-supplied, verified Cloudflare route snapshot, with no Cloudflare credential and no live API call. Strict bounded validation, exact origin host plus published port matching, per-record preview reasons, explicit snapshot freshness, and Access configuration reported while enforcement stays unknown.
- Revision-safe atomic apply that only fills blank application URLs and `unknown` exposure (set to `reverse-proxy`, never `public`), preserves manual values, groups multiple routes for one service into a single update, and fails closed on stale previews, stale snapshots, or concurrent edits.
- A documented operator command, `scripts/cloudflare-snapshot.mjs`, for preview and apply.

## 1.5.2

### Changed

- Exposure is no longer classified or overwritten from container metadata. Docker bindings do not prove reachability: loopback can be routed or tunnelled, and a named network does not prove an internal-only topology. Manual and verified tunnel classifications are preserved.
- A stopped container is distinct from a missing one: its port state is `unknown`, and previously owned port rows and their observed fingerprint are retained until ports are observable again. The dashboard shows a separate `Stopped` count.
- Completeness treats host networking as not requiring separate port rows, while named volumes, no mounts, and secret-only mounts remain valid not-applicable evidence. Statelessness is only accepted from observation evidence.
- Portainer reconciliation discovers dependencies only from explicit Docker Compose metadata. Absent, malformed, or truncated labels are `unknown`; only an explicit empty label is `none`. Targets resolve through current container bindings within one environment, manual edges are preserved, and removed observed edges are not resurrected while the source is unknown.
- Removed a duplicated `Unclassified` summary card. A successful **Sync now** response now reports `running: false`, so the action re-enables without a page reload.

### Security

- Refreshed the locked `semver` dependency to patched `7.8.6` for the audit gate.

## 1.5.1

### Fixed

- Reuse an existing StackMap host by IP address before name during the first Portainer sync, avoiding a duplicate host when Portainer's environment label differs.
- Do not create a second service for a container name that is already recorded on another host; report the conflict instead.
- Never capture pre-existing sensitive mount paths (such as the Docker socket) as sync-owned, so repeated sync cannot remove them, and keep the second cycle idempotent.

## 1.5.0

### Added

- Opt-in, read-only continuous Portainer reconciliation with a server-side credential, configurable polling (five minutes by default), a manual **Sync now** action, status/backoff visibility, and stable identity across container recreation.
- Observed-versus-manual field ownership so user-edited values are preserved, plus named-volume and no-mount handling that never invents paths. Containers that disappear are reported but never deleted or retired.
- Persisted per-service observations so the dashboard distinguishes not-applicable ports, mounts, and networks from unknown facts, while exposure and other human classifications remain visible as Unclassified.
- Portainer reconciliation state migration (database schema version 5).

### Security

- The sync token stays on the server and is never sent to the browser. There is no Docker socket or unrestricted Docker proxy, and partial or failed discovery leaves inventory unchanged.

## 1.4.0

### Added

- Light, dark, and system themes with production persistence and session-only demo behavior.
- Unified discovery retaining Portainer and adding restricted Docker Engine inventory plus safe Compose YAML paste/upload, all reusing reviewable create-only import.

### Changed

- Compose candidates are recorded as planned declarations rather than live container state.

### Security

- Keep Docker credentials server-side, request only fixed read-only inventory endpoints, project allowlisted fields, and reject redirects.
- Parse Compose YAML without execution or interpolation, ignore secrets/environment/labels/commands, bound projected data and preview capacity, and re-validate reviewed selections before import.
- Patch production dependency advisories in Fastify, `@fastify/static`, and `fast-uri`.

## 1.3.0

### Added

- Infer conservative purposes for high-confidence Portainer bind-mount destinations and let users edit or clear those purposes in the preview before explicit create-only import confirmation.

### Changed

- Clarify the configuration-path warning without changing its configuration-specific behavior.

## 1.2.1

### Fixed

- Allow a Portainer container to be imported again after its previously imported StackMap service is deleted, while preserving atomic create-only import and duplicate protection for live bindings.

## 1.2.0

### Added

- Add preview-scoped controls to select or clear all importable Portainer services and assign one target host to the current selection, while preserving per-service edits and explicit confirmation.

## 1.1.3

### Fixed

- Accept Docker container summaries whose unpublished ports omit `IP` and omit or return null for `PublicPort`, without creating false host-port mappings.

## 1.1.2

### Fixed

- Recognize Portainer local Docker environments that report endpoint type 1 with a blank `ContainerEngine`, while preserving explicit Docker-engine support and rejecting unsupported or non-Docker endpoint types.

## 1.1.1

### Added

- Allow cleartext Portainer HTTP only when startup and per-request connection resolution are exclusively RFC1918 IPv4.

### Security

- Pin HTTP connections to the per-request validated private address set, reject DNS rebinding and all non-RFC1918/IPv6 results before sending `X-API-Key`, and preserve redirect rejection and normal HTTPS certificate validation.

## Earlier releases

### Added

- First functional local-first StackMap MVP increment
- IndexedDB persistence through Dexie with a versioned local schema
- Service creation, editing, retirement, confirmed permanent deletion, search, and filters
- Multiple service ports, service dependencies, and optional host assignments
- Minimal host creation, editing, assignment, and referenced-host deletion protection
- Duplicate host-port conflict warnings and incomplete-record indicators
- Versioned JSON export plus validated, confirmed JSON import
- Responsive desktop and tablet interface with clear empty states
- Optional service descriptions, container names, Docker images, and application URLs
- Duplicate container-name warnings for non-retired services on the same host
- IndexedDB version 3 migration and JSON schema version 2 with version 1 import compatibility
- Repeatable Docker path mappings with purpose, read-only status, search, display, and initial warnings
- IndexedDB version 4 legacy-path migration and JSON schema version 3 with version 1 and 2 import compatibility
- Dedicated responsive Port Map with host grouping, Unassigned host handling, host filtering, searchable assignments, conflict relationships, incomplete-state details, and edit-from-map actions
- Dedicated responsive Path Map with host and normalized host-path grouping, shared-path details, warning reuse, searchable mappings, host filtering, incomplete states, and edit-from-map actions
- Unit, database, UI behavior, and Playwright coverage for the MVP workflows
- Production multi-stage Docker image with a non-root nginx runtime, SPA routing, caching, security headers, and container health check
- Hardened Docker Compose and copy-and-paste Portainer Stack deployment examples without an application-data volume
- GitHub Container Registry workflow for `latest`, semantic-version, and immutable commit image tags
- Self-hosting documentation for browser IndexedDB persistence, JSON backups, stable origins, upgrades, and reverse proxies

### Fixed

- Support local record ID generation in plain HTTP LAN deployments where `crypto.randomUUID()` is unavailable
- Persist the local dataset schema version and migrate existing version 1 databases safely
- Reject invalid timestamps, blank IDs, self-dependencies, and duplicate dependency IDs during import
- Preserve existing data when an imported replacement cannot be written
- Ignore empty port rows and detect duplicate host ports within a single service
- Show service dependencies in the overview
- Report storage failures without silently closing forms
- Provide accurate retirement feedback and record-specific accessible action labels
- Explain referenced-host deletion protection without relying on hover text
