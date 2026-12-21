# Release Notes

## StackMap v1.6.0

### Highlights

- Adds continuous, opt-in reconciliation for operator-configured Docker targets alongside Portainer, using the same restricted read-only endpoints (`/info`, `/version`, `/containers/json?all=true`). No Docker socket, generic proxy or new credentials.
- Each target reports its own status, freshness, failures and backoff in the Docker tab, with a manual **Sync now** action. Configure with `STACKMAP_DOCKER_SYNC_ENABLED` and an optional bounded interval.
- Multi-source ownership is deterministic: a source never acquires a manual or foreign value merely by matching it, and only the source that applied a row or dependency edge can update or remove it.
- A failed, partial or unavailable source is reported as unknown and never erases another source's evidence. Disappeared containers are reported but never deleted or retired.

### Upgrade guidance

No database schema change. Keep the same `/config` mount and make a cold backup before replacing the image. The 1.5.3 image remains a valid rollback target for the same database.

## StackMap v1.5.3

### Highlights

- Adds opt-in reconciliation of a verified Cloudflare route snapshot supplied by the operator. StackMap never contacts Cloudflare and never accepts a Cloudflare credential.
- Matching is exact: the origin host must equal one host and the origin port must equal one published service port on that host. Unmatched, ambiguous, and skipped routes are reported, never guessed.
- Preview shows per-record before/after values, reasons, snapshot freshness, and Access configuration. Access enforcement is always unknown because configuration is not proof that a policy is applied.
- Apply requires the preview token and inventory revision, rechecks freshness, and updates each service once. It fills only blank application URLs and `unknown` exposure, setting exposure to `reverse-proxy` and never `public`; manual values are preserved.
- A documented CLI (`scripts/cloudflare-snapshot.mjs`) provides the operator preview/apply workflow.

### Upgrade guidance

No database schema change. Keep the same `/config` mount and make a cold backup before replacing the image. The 1.5.2 image remains a valid rollback target for the same database.

### Known limitations

- The snapshot is manual input: there is no live Cloudflare source and no automatic refresh. Provenance is returned with the result but not persisted.
- Exposure classification outside a verified tunnel snapshot remains manual.
- No UI is provided for snapshot reconciliation; the CLI and HTTP API are the interface.

### Validation

Release-candidate validation covers strict snapshot parsing, exact matching, ambiguous hostnames and origins, grouped per-service updates, order-independent Access evidence, manual preservation, revision and freshness conflicts, existing request-trust gates, the complete application and demo suites, both builds, and Linux/amd64 container validation.

## StackMap v1.5.2

### Highlights

- Exposure is never classified or overwritten from container metadata. Published ports prove neither LAN-only reachability nor the absence of public exposure, and a named network does not prove an internal-only topology. Manual and verified tunnel classifications are preserved.
- Stopped containers are distinct from missing ones: ports are recorded as `unknown` rather than `none`, previously owned port rows and their fingerprint are retained, and the dashboard reports a separate `Stopped` count.
- Completeness keeps named volumes, no mounts, and secret-only mounts as valid not-applicable evidence, does not require separate port rows for host networking, and only treats a service as stateless when observation evidence says so.
- Portainer reconciliation discovers dependencies only from explicit Compose metadata. Absent, malformed, or truncated labels are `unknown`; an explicit empty label is `none`. Targets must resolve through current container bindings in the same environment; manual edges are preserved and removed observed edges are not resurrected while the source is unknown.
- The duplicated `Unclassified` summary card is removed, and a successful **Sync now** re-enables the action without a reload.

### Upgrade guidance

No database schema change. Keep the same `/config` mount and make a cold backup before replacing the image. The 1.5.1 image remains a valid rollback target for the same database.

### Known limitations

- Exposure classification remains manual or tunnel-verified; StackMap does not infer reachability from Docker metadata.
- Dependency targets created in the same cycle converge on the next cycle, and the import preview does not display discovered dependencies.
- Cloudflare route reconciliation remains a separate follow-up.

### Validation

Release-candidate validation covers stopped versus running port ownership, exposure preservation and non-overwrite, host-network and named-volume completeness, Compose dependency provenance (absent, malformed, empty, unresolved, removed, cross-environment, manual edges), duplicate summary removal, Sync now status, the complete application and demo suites, both builds, and the Linux/amd64 container validation.

## StackMap v1.5.1

### Highlights

- Corrects first-sync identity: an existing host is reused by IP address before name, so a Portainer environment label that differs from the StackMap host name cannot create a duplicate host.
- Refuses to create a second service when the same container name is already recorded on another host.
- Sensitive mounts are never adopted as sync-owned, so a pre-existing Docker socket or secret path is preserved and a repeated sync is fully idempotent.

### Upgrade guidance

This is a corrective release with no database schema change from 1.5.0. Keep the same `/config` mount and make a cold backup before replacing the image. Rollback to the 1.5.0 image is compatible with the same database.

### Known limitations

- Reconciliation is read-only and never deletes or retires services.
- Named volumes are not converted into bind paths, and containers with no mounts produce no paths.
- Published container validation covers Linux/amd64; ARM64 remains unvalidated.

### Validation

Release-candidate validation covers repeated sync after manual overrides, changed and removed ports and paths, read-only changes, sensitive-path preservation, host adoption, cross-host duplicate refusal, named volumes and no-mount containers, partial-failure rollback, backoff and reset, and a private two-cycle run against a clone of the real database with real read-only Portainer metadata.

## StackMap v1.5.0

### Highlights

- Adds opt-in, read-only Portainer reconciliation. When configured with a server-side read-only Portainer API token, StackMap polls every five minutes by default and offers a manual **Sync now** action.
- Container identity is based on the stable container name rather than the Docker container ID, so a recreated container updates its existing StackMap record instead of creating a duplicate.
- Fields are owned separately: a value is refreshed only when it still matches what StackMap last observed. Values you changed manually are preserved and reported.
- Named volumes are not turned into invented bind paths, containers with no mounts produce no paths, and containers that disappear are reported as no longer observed without being deleted or retired.
- Per-service observations are persisted for matched, legacy, unmatched, and manual records. The dashboard now separates structural **Incomplete** records from **Unclassified** enrichment such as an unknown exposure classification.
- Per-service observations record container presence and whether ports, mounts, and networks were observed or not applicable. The dashboard separates structural incompleteness from enrichment that still needs classification, such as unknown exposure.
- Sync is disabled by default and requires `STACKMAP_PORTAINER_URL`, `STACKMAP_PORTAINER_TOKEN`, and `STACKMAP_PORTAINER_SYNC_ENABLED=true`. `STACKMAP_PORTAINER_SYNC_INTERVAL_MS` configures polling between one minute and 24 hours.

### Upgrade guidance

Before upgrading, download a server JSON backup and stop StackMap cleanly to make a cold backup of the complete `/config` directory. Version 1.5.0 adds database schema migration 5 for reconciliation state. The migration is forward-only: after it runs, an older image cannot open the database, so rollback requires the matching cold backup and the previous image. Existing inventory, Portainer provenance, and portable backup schema version 1 remain compatible.

Use a least-privilege, read-only Portainer token. Leave sync unset to keep the previous manual import behavior. The public demo has no sync and no browser persistence.

### Known limitations

- Reconciliation is read-only toward Portainer and never deletes or retires StackMap services.
- Renaming a container creates a new identity; the old record is retained and reported missing.
- Portainer environments must be reachable with the configured token. A partial or failed discovery makes no inventory changes.
- Published container validation covers Linux/amd64; ARM64 remains unvalidated.

### Validation

Release-candidate validation covers identity across recreation, manual ownership, named volumes and no-mount containers, secret-mount exclusion, partial-failure rollback, exponential backoff and reset, no auto-delete, capacity and projected-data bounds, API token non-exposure, complete application and demo suites, production and demo builds, and Linux/amd64 container validation.

## StackMap v1.4.0

### Highlights

- Adds light, dark, and system themes across the application. The self-hosted deployment remembers the choice; the public demo applies it for the current page only.
- Adds unified discovery alongside Portainer: restricted Docker Engine inventory for operator-configured targets, and safe Compose YAML paste/upload. Both reuse the existing preview, duplicate protection, and explicitly acknowledged create-only import.
- Docker targets are configured server-side with `STACKMAP_DOCKER_TARGETS`. StackMap requests only `/info`, `/version`, and `/containers/json?all=true`, rejects redirects, projects an allowlist of inventory fields, and never reads environment variables or labels.
- Compose parsing never executes or interpolates the file. Environment, `env_file`, secrets, configs, labels, commands, and entrypoints are ignored; projected data and active previews are bounded.
- Compose records are marked `planned` and labeled as declared configuration, not live container state.

### Upgrade guidance

Before upgrading, download a server JSON backup and stop StackMap cleanly to make a cold backup of the complete `/config` directory. Preserve the same `/config` mount when recreating the container. Version 1.4.0 makes no database or portable-backup schema change, so existing v1.3.0 inventory and Portainer provenance remain compatible, and the previous `1.3.0` image remains a valid rollback target.

### Known limitations

- Docker discovery requires operator-configured targets and only reads the fixed inventory endpoints; SSH, Podman, Proxmox, and Kubernetes are not implemented.
- Compose import records declared configuration only and does not deploy, validate, or reconcile a live stack.
- Portainer and Docker import remain manual and create-only, with no synchronization, polling, background refresh, overwrite, merge, or service updates.
- Cleartext HTTP for Portainer remains restricted to destinations resolving exclusively to RFC1918 IPv4; HTTPS remains preferred.
- Published container validation covers Linux/amd64; ARM64 remains unvalidated.

### Validation

Release-candidate validation covers theme resolution, persistence, demo isolation, Docker target validation and redaction, Compose parsing, confirmation tampering, projection and preview-cache bounds, dependency audit, complete application and demo suites, production and demo builds, and Linux/amd64 container validation.

## StackMap v1.3.0

### Highlights

- Infers `Configuration`, `Metadata`, or `Media library` for high-confidence Portainer bind-mount destinations while leaving `/data` and other ambiguous paths blank.
- Shows every included bind mount's purpose in the Portainer preview so it can be edited or cleared before confirmation; the confirmed create-only import persists exactly that final value.
- Rewords the configuration-path warning as `No path is marked for configuration.` without broadening it into a generic missing-purpose warning.

### Upgrade guidance

Before upgrading, download a server JSON backup and stop StackMap cleanly to make a cold backup of the complete `/config` directory. Preserve the same `/config` mount when recreating the container. Version 1.3.0 makes no database or portable-backup schema change, so existing v1.2.1 inventory and Portainer provenance remain compatible.

### Known limitations

- Purpose inference uses only exact, high-confidence terminal segments of absolute container paths. It does not inspect host paths, image names, labels, or partial/fuzzy matches, and generic `/data` remains blank.
- Portainer import remains manual and create-only, with no synchronization, polling, background refresh, overwrite, merge, or service updates.
- Cleartext HTTP remains restricted to destinations resolving exclusively to RFC1918 IPv4; HTTPS remains preferred.
- Cloudflare Access integration and custom TLS trust controls are not included.
- Published container validation covers Linux/amd64; ARM64 remains unvalidated.

### Validation

Release-candidate validation covers inference and normalization, ambiguous-path exclusions, editable and clearable preview values, confirmation tamper rejection, exact persisted overrides, retained stale/live binding and bulk-control behavior, complete application and demo suites, and Linux/amd64 container validation.

## StackMap v1.2.1

### Highlights

- Restores intentional Portainer re-import after a previously imported StackMap service is deleted. Preserved container provenance with no live service target is eligible again, and confirmed import atomically attaches that provenance to the newly created service.
- Keeps live bindings protected from accidental duplicate imports and restores that protection immediately after a successful re-import.
- Preserves v1.2.0 bulk selection, valid-host intersection, cross-environment restrictions, conflict recomputation, explicit confirmation, and preview-only behavior.

### Upgrade guidance

Before upgrading, download a server JSON backup and stop StackMap cleanly to make a cold backup of the complete `/config` directory. Preserve the same `/config` mount when recreating the container. Version 1.2.1 makes no database or portable-backup schema change, so existing v1.2.0 data and preserved Portainer provenance remain compatible.

### Known limitations

- Portainer import remains manual and create-only. Re-import is available only when the prior binding no longer targets an existing StackMap service; live bindings remain protected.
- There is no synchronization, polling, background refresh, overwrite, merge, or service update behavior.
- Cleartext HTTP remains restricted to destinations resolving exclusively to RFC1918 IPv4; HTTPS remains preferred.
- Cloudflare Access integration and custom TLS trust controls are not included.
- Published container validation covers Linux/amd64; ARM64 remains unvalidated.

### Validation

Release-candidate validation covers the import-delete-preview-re-import lifecycle, stale-row atomic reattachment and rollback, restored repeat-import protection, live-binding rejection, zero-eligible bulk controls, the retained v1.2.0 Portainer preview matrix, complete application and demo suites, and Linux/amd64 container validation.

## StackMap v1.2.0

### Highlights

- Adds a `Select all services` control to the Portainer preview, with clear-all and indeterminate states. Stopped and paused containers remain unselected by default but are included by an explicit select-all action when importable.
- Adds selected-only bulk target-host assignment using the same valid preview hosts and conflict rules as the existing per-service host controls.
- Keeps provenance-bound containers excluded and preserves preview-only edits, explicit confirmation, atomic create-only import, SQLite authority, Portainer security controls, and public-demo isolation.

### Upgrade guidance

Before upgrading, download a server JSON backup and stop StackMap cleanly to make a cold backup of the complete `/config` directory. Preserve the same `/config` mount when recreating the container. Version 1.2.0 makes no database or portable-backup schema change, so existing v1.1.3 data remains compatible.

### Known limitations

- Bulk selection and host assignment apply only to the active preview and are discarded on cancellation, completion, refresh, or preview replacement.
- Portainer import remains manual and create-only, with no synchronization, polling, background refresh, overwrite, merge, or service updates.
- Cleartext HTTP remains restricted to destinations resolving exclusively to RFC1918 IPv4; HTTPS remains preferred.
- Cloudflare Access integration and custom TLS trust controls are not included.
- Published container validation covers Linux/amd64; ARM64 remains unvalidated.

### Validation

Release-candidate validation covers aggregate select, clear, and indeterminate states; stopped, paused, and provenance-bound behavior; selected-only host assignment; conflict recomputation; per-service control regressions; explicit confirmation; the complete application and demo suites; and Linux/amd64 container validation.

## StackMap v1.1.3

### Highlights

- Accepts valid Docker container-list port summaries for unpublished ports when `IP` is omitted and `PublicPort` is omitted or null.
- Keeps unpublished container ports in Portainer preview and import without manufacturing host-port mappings or conflicts.
- Preserves published-port behavior, strict required-field validation, duplicate and protocol handling, and all existing Portainer security and create-only import boundaries.

### Upgrade guidance

Before upgrading, download a server JSON backup and stop StackMap cleanly to make a cold backup of the complete `/config` directory. Preserve the same `/config` mount when recreating the container. Version 1.1.3 makes no database or portable-backup schema change, so existing v1.1.2 data remains compatible.

### Known limitations

- Portainer import remains manual and create-only, with no synchronization, polling, background refresh, overwrite, merge, or service updates.
- Cleartext HTTP remains restricted to destinations resolving exclusively to RFC1918 IPv4; HTTPS remains preferred.
- Cloudflare Access integration and custom TLS trust controls are not included.
- Published container validation covers Linux/amd64; ARM64 remains unvalidated.

### Validation

Release-candidate validation covers exact real-world unpublished-port response shapes, strict required and malformed-field rejection, published-port compatibility, preview and import behavior, the complete application and demo suites, and Linux/amd64 container validation.

## StackMap v1.1.2

### Highlights

- Recognizes valid local Docker Portainer environments that report `Type: 1` with a blank `ContainerEngine`.
- Preserves support for environments that explicitly report the Docker container engine and continues rejecting unsupported or non-Docker endpoint types.
- Keeps the existing manual, create-only import workflow, SQLite provenance, short-lived API-token handling, fixed read-only route allowlist, RFC1918 HTTP policy, HTTPS validation, and public-demo isolation unchanged.

### Upgrade guidance

Before upgrading, download a server JSON backup and stop StackMap cleanly to make a cold backup of the complete `/config` directory. Preserve the same `/config` mount when recreating the container. Version 1.1.2 makes no database or portable-backup schema change, so existing v1.1.1 data remains compatible.

### Known limitations

- Portainer import remains manual and create-only, with no synchronization, polling, background refresh, overwrite, merge, or service updates.
- Cleartext HTTP remains restricted to destinations resolving exclusively to RFC1918 IPv4; HTTPS remains preferred.
- Cloudflare Access integration and custom TLS trust controls are not included.
- Published container validation covers Linux/amd64; ARM64 remains unvalidated.

### Validation

Release-candidate validation covers the exact local Docker endpoint response, explicit Docker-engine compatibility, unsupported/non-Docker rejection, existing discovery and import regressions, the complete application and demo suites, and Linux/amd64 container validation.

## StackMap v1.1.1

### Highlights

- Allows `STACKMAP_PORTAINER_URL` to use HTTP only when startup resolution and every actual connection resolve exclusively to RFC1918 IPv4.
- Pins each HTTP connection to its validated address set while preserving the configured hostname, preventing DNS rebinding from redirecting API-token traffic.
- Rejects public, mixed, IPv6, loopback, link-local, metadata-service, multicast, unspecified, CGNAT, and every other non-RFC1918 HTTP destination before sending credentials.
- Preserves HTTPS certificate validation, redirect rejection, the fixed GET-only endpoint allowlist, short-lived in-memory tokens, strict response projection, SQLite authority, and public-demo isolation.

### Upgrade guidance

Before upgrading, download a server JSON backup and stop StackMap cleanly to make a cold backup of the complete `/config` directory. Preserve the same `/config` mount when recreating the container. Version 1.1.1 makes no database or portable-backup schema change, so existing v1.1.0 data remains compatible.

HTTPS remains preferred. Operators choosing HTTP must use a trusted private LAN and understand that cleartext traffic exposes the Portainer API token and discovered inventory to observers on that network. There is no TLS-verification bypass.

### Known limitations

- HTTP is limited to destinations resolving exclusively to `10.0.0.0/8`, `172.16.0.0/12`, or `192.168.0.0/16`; IPv6 and mixed address sets are rejected.
- Portainer import remains manual and create-only, with no synchronization, polling, background refresh, overwrite, merge, or service updates.
- Cloudflare Access integration and custom TLS trust controls are not included.
- Published container validation covers Linux/amd64; ARM64 remains unvalidated.

### Validation

Release-candidate validation covers focused address-policy, DNS-rebinding, connection-pinning, redirect, credential, and HTTPS regressions; the complete application and demo suites; and a real RFC1918 Docker-network Portainer import through the hardened production container.

## StackMap v1.1.0

### Highlights

- Adds production-only manual Portainer discovery, preview, and explicitly confirmed create-only import.
- Imports selected hosts, services, ports, and bind mounts atomically into authoritative SQLite and records non-secret repeat-import bindings.
- Uses a server-configured HTTPS origin and short-lived in-memory API tokens with a fixed read-only endpoint allowlist.
- Rejects stale, expired, reused, tampered, or already-bound confirmations without partial writes; existing services are never updated or synchronized.
- Keeps portable backup schema version 1 unchanged. Successful full restore clears Portainer provenance transactionally.
- The public demo remains isolated and contains no Portainer integration.

### Upgrade guidance

Before upgrading, download a server JSON backup and stop StackMap cleanly to make a cold backup of the
complete `/config` directory. Preserve the same `/config` mount when recreating the container and wait
for the health check before verifying inventory and Portainer import in the UI.

The SQLite database schema migrates forward transactionally at startup. StackMap v1.1.0 adds Portainer
provenance tables while leaving portable JSON backup schema version 1 unchanged. Rollback is safe only
when the older image recognizes the upgraded database schema. Otherwise, stop StackMap and restore the
matching cold `/config` backup before starting the older image; do not run an older image against an
unsupported schema.

### Known limitations

- Portainer import is manual and create-only. There is no synchronization, polling, background refresh,
  automatic import, overwrite, merge, or update of existing services.
- Import supports only the approved read-only Portainer environment, Docker info/version, and container
  list routes. It does not inspect containers, access the Docker socket, or mutate Portainer or Docker.
- Bind mounts can be imported; named and anonymous volume backing paths are skipped with a warning.
  Multiple networks require explicit selection, and dependencies are not inferred.
- API tokens are entered for each discovery session and remain only in short-lived server memory.
- Published container validation covers Linux/amd64; ARM64 remains unvalidated.

### Validation

Release-candidate validation passed lint, 196 unit/integration/component tests, production and demo
builds, 12 production browser E2E tests, the isolated demo E2E test, the production dependency audit,
Linux/amd64 image and deployment/backup/upgrade/failure regressions, `git diff --check`, and Semgrep.

## StackMap v1.0.0

**Status:** Released. The `v1.0.0` tag and GitHub Release exist. The production container and public demo
were published through their separately approved workflows.

### Highlights

- One non-root Node.js 24/Fastify process serves the React application and same-origin API.
- SQLite at `/config/stackmap.db` is authoritative for all production inventory and is shared across browsers.
- The normalized inventory includes hosts, services, ordered ports, ordered paths, and dependencies with optimistic concurrency.
- Server backup schema version 1 supports complete portable export plus validated, explicitly confirmed, atomic replacement.
- Forward database migrations, health checks, graceful shutdown, durable restart/recreation, concurrent-client conflicts, cold backup/restore, unsupported-schema failure, and unwritable-volume failure are validated.
- Retired IndexedDB data is never opened, changed, or deleted by the current application.
- The separate Cloudflare Pages demo uses bundled sample data and session-only memory with no production or browser persistence.

### Upgrade notes

Before changing images, download a server JSON backup and make a cold backup of the complete stopped
`/config` directory. Preserve the same `/config` mount when recreating the container. Migrations are
forward-only; rollback requires an image that understands the current schema or the matching cold backup.
See [Deployment and operations](deployment-and-operations.md).

### Legacy-data note

The temporary browser migration workflow has ended. Existing successfully migrated SQLite inventories
remain compatible. Browser-local data that was not migrated must be recovered with a compatible older
release or an existing JSON export. Current StackMap does not inspect or delete that browser data.

### Known limitations

- JSON restore supports server backup schema version 1 only and is manual, destructive, and replace-only.
- Scheduled, cloud, incremental, partial, and merge backup/restore are not available.
- Cold backup requires a cleanly stopped container and the complete `/config` directory; live copying of
  only `stackmap.db` is unsupported.
- Database migrations are forward-only, and older images may require a matching cold backup.
- Authentication, accounts, telemetry, external persistence, Docker socket access, automatic discovery,
  monitoring, and automatic updates are not included.
- Published container validation currently covers Linux/amd64 only; ARM64 remains unvalidated.
- Demo edits are intentionally temporary and reset on refresh; the demo is not a hosted production edition.

### Validation expected before release approval

- Lint, unit/integration/component tests, production build, and production browser E2E
- Demo build, artifact safeguards, and focused demo browser E2E
- Production dependency audit
- Linux/amd64 image build, container smoke validation, and deployment/backup/upgrade/failure matrix
- Link and command review, `git diff --check`, exact-head GitHub Actions, and Semgrep
