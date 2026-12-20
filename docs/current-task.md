# StackMap Current Task

## Portainer reconciliation and personal inventory repair

- **Status:** In progress (implementation on a draft PR; production schema change and release gated)
- **Tracker task:** `caf7da88-55a0-4dd9-8316-70a216ad6df0` - StackMap - repair personal inventory and continuous Portainer reconciliation
- **Authoritative plan:** Project Tracker task payload for `caf7da88-55a0-4dd9-8316-70a216ad6df0`
- **Implementation branch:** `codex/portainer-continuous-reconciliation`
- **Datastore authority:** SQLite at `/config/stackmap.db` remains the sole production-authoritative inventory and provenance datastore.
- **Goal:** Repair the live personal inventory through the existing revision-safe API, then add opt-in read-only Portainer reconciliation to the existing application as a reviewable draft PR.

### Scope

- Phase A (live, separate evidence): match existing StackMap records to actual Portainer/Docker containers unambiguously, back up first, and fill only missing observed fields, mounts, ports, and conservative purposes. Preserve manual fields, never delete or retire, exclude secret mounts, and document exceptions.
- Phase B (code): opt-in sync with a server-side least-privilege Portainer token, default five-minute configurable polling, **Sync now**, stable identity across container recreation, observed-versus-manual ownership, named-volume and no-mount semantics, status and backoff visibility, no inventory changes on partial or failed discovery, and no automatic delete or retire.
- Preserve existing manual import, backup/restore, SQLite authority, and demo isolation. No Docker socket or unrestricted proxy.

### Explicit exclusions

No new credentials or permissions without approval, no production deployment of the schema change or release without explicit authorization, no public exposure, DNS change, history rewrite, or unrelated infrastructure change. No real inventory or secrets in Git, PRs, or logs.

### Validation

- `npm run lint`, `npm test`, `npm run build`, `npm run build:demo`, production and demo E2E, `npm audit --omit=dev`, and `git diff --check`.
- Focused tests for identity across recreation, manual ownership, named volumes, no-mount and secret mounts, partial-failure rollback, backoff/reset, no auto-delete, token non-exposure, migration 5, and API status/trigger behavior.
- Container validation covers migration 5 and the full deployment, backup, upgrade, and failure paths on the draft PR CI.

### Prior plan

The StackMap v1.4.0 theme and discovery task is Complete and released. This task preserves that behavior.
