# Contributing

StackMap is a personal, self-hosted project. Contributions are welcome within its stated scope, but
support, fixes, and response times are not guaranteed.

## Reporting issues

Use the [Bug Report issue template](.github/ISSUE_TEMPLATE/bug_report.md) and include the affected
version tag, your deployment method (Portainer stack or source), and the smallest reproduction you can.
For security concerns, follow [SECURITY.md](SECURITY.md) instead.

## Proposing changes

1. Open an issue first to confirm the change is in scope.
2. Work on a feature branch from `main`; do not work directly on `main`.
3. Add or update tests for changed behavior and run `npm run lint`, `npm test`, and `npm run build`
   (and `npm run test:e2e` for frontend, persistence, or deployment changes) before pushing.
4. Open a pull request describing the problem and solution. Merge is manual and gated on review.

The application has an explicit architecture: SQLite at `/config/stackmap.db` is the sole production
datastore, discovery sources are restricted and read-only, the demo is isolated and synthetic, and no
cloud or external service, accounts, telemetry, or Docker-socket access is added without prior approval.
Please keep changes consistent with those constraints.
