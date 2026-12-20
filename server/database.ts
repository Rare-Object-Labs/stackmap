import { createHash } from 'node:crypto'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

export interface Migration {
  version: number
  name: string
  checksum: string
  apply: (connection: Database.Database) => void
}

const bootstrapSchemaSql = `
  CREATE TABLE application_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;
`
const bootstrapFingerprint = `${bootstrapSchemaSql}
INSERT application_metadata installation_id from randomUUID
INSERT application_metadata created_at from ISO timestamp`

const inventorySchemaSql = `
  CREATE TABLE hosts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('physical', 'virtual-machine', 'container-host', 'nas', 'other', 'unknown')),
    ip_address TEXT NOT NULL,
    operating_system TEXT NOT NULL,
    notes TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE services (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    container_name TEXT NOT NULL,
    docker_image TEXT NOT NULL,
    description TEXT NOT NULL,
    application_url TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'planned', 'paused', 'retired')),
    host_id TEXT REFERENCES hosts(id) ON UPDATE CASCADE ON DELETE RESTRICT,
    internal_url TEXT NOT NULL,
    network TEXT NOT NULL,
    exposure TEXT NOT NULL CHECK (exposure IN ('local', 'vpn', 'reverse-proxy', 'public', 'unknown')),
    notes TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE service_ports (
    id TEXT NOT NULL,
    service_id TEXT NOT NULL REFERENCES services(id) ON UPDATE CASCADE ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    host_port INTEGER CHECK (host_port BETWEEN 1 AND 65535),
    container_port INTEGER CHECK (container_port BETWEEN 1 AND 65535),
    protocol TEXT NOT NULL CHECK (protocol IN ('tcp', 'udp', 'both', 'unknown')),
    description TEXT NOT NULL,
    CHECK (host_port IS NOT NULL OR container_port IS NOT NULL),
    PRIMARY KEY (service_id, id),
    UNIQUE (service_id, position)
  ) STRICT;

  CREATE TABLE service_paths (
    id TEXT NOT NULL,
    service_id TEXT NOT NULL REFERENCES services(id) ON UPDATE CASCADE ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    host_path TEXT NOT NULL,
    container_path TEXT NOT NULL,
    purpose TEXT NOT NULL,
    read_only INTEGER NOT NULL CHECK (read_only IN (0, 1)),
    CHECK (length(trim(host_path)) > 0 OR length(trim(container_path)) > 0 OR length(trim(purpose)) > 0),
    PRIMARY KEY (service_id, id),
    UNIQUE (service_id, position)
  ) STRICT;

  CREATE TABLE service_dependencies (
    service_id TEXT NOT NULL REFERENCES services(id) ON UPDATE CASCADE ON DELETE CASCADE,
    dependency_id TEXT NOT NULL REFERENCES services(id) ON UPDATE CASCADE ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    PRIMARY KEY (service_id, dependency_id),
    UNIQUE (service_id, position),
    CHECK (service_id <> dependency_id)
  ) STRICT;

  CREATE INDEX services_host_id_idx ON services(host_id);
  CREATE INDEX service_ports_service_id_idx ON service_ports(service_id);
  CREATE INDEX service_paths_service_id_idx ON service_paths(service_id);
  CREATE INDEX service_dependencies_dependency_id_idx ON service_dependencies(dependency_id);
`
const inventoryFingerprint = `${inventorySchemaSql}
INSERT application_metadata inventory_revision 0`

const legacyMigrationReceiptSchemaSql = `
  CREATE TABLE legacy_migration_receipt (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    fingerprint TEXT NOT NULL,
    imported_at TEXT NOT NULL,
    inventory_revision INTEGER NOT NULL CHECK (inventory_revision >= 1),
    legacy_schema_version INTEGER NOT NULL CHECK (legacy_schema_version = 3)
  ) STRICT;
`

const portainerProvenanceSchemaSql = `
  CREATE TABLE portainer_sources (
    id INTEGER PRIMARY KEY,
    origin TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_imported_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE portainer_host_bindings (
    source_id INTEGER NOT NULL REFERENCES portainer_sources(id) ON DELETE CASCADE,
    environment_id INTEGER NOT NULL CHECK (environment_id > 0),
    host_id TEXT REFERENCES hosts(id) ON UPDATE CASCADE ON DELETE SET NULL,
    imported_at TEXT NOT NULL,
    PRIMARY KEY (source_id, environment_id)
  ) STRICT;

  CREATE TABLE portainer_container_bindings (
    source_id INTEGER NOT NULL REFERENCES portainer_sources(id) ON DELETE CASCADE,
    environment_id INTEGER NOT NULL CHECK (environment_id > 0),
    container_id TEXT NOT NULL,
    service_id TEXT REFERENCES services(id) ON UPDATE CASCADE ON DELETE SET NULL,
    imported_at TEXT NOT NULL,
    PRIMARY KEY (source_id, environment_id, container_id),
    CHECK (length(trim(container_id)) > 0)
  ) STRICT;

  CREATE INDEX portainer_host_bindings_host_idx ON portainer_host_bindings(host_id);
  CREATE INDEX portainer_container_bindings_service_idx ON portainer_container_bindings(service_id);
`

const portainerSyncSchemaSql = `
  CREATE TABLE portainer_sync_state (
    origin TEXT PRIMARY KEY,
    last_attempt_at TEXT,
    last_success_at TEXT,
    last_error TEXT NOT NULL DEFAULT '',
    consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    next_attempt_at TEXT,
    summary_json TEXT NOT NULL DEFAULT '{}'
  ) STRICT;

  CREATE TABLE portainer_sync_services (
    origin TEXT NOT NULL,
    environment_id INTEGER NOT NULL CHECK (environment_id > 0),
    identity TEXT NOT NULL,
    container_id TEXT NOT NULL,
    service_id TEXT REFERENCES services(id) ON UPDATE CASCADE ON DELETE CASCADE,
    observed_json TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    missing_since TEXT,
    PRIMARY KEY (origin, environment_id, identity),
    CHECK (length(trim(origin)) > 0),
    CHECK (length(trim(identity)) > 0),
    CHECK (length(trim(container_id)) > 0)
  ) STRICT;

  CREATE INDEX portainer_sync_services_service_idx ON portainer_sync_services(service_id);

  CREATE TABLE service_observations (
    service_id TEXT PRIMARY KEY REFERENCES services(id) ON UPDATE CASCADE ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('sync', 'manual', 'legacy')),
    container_present INTEGER NOT NULL CHECK (container_present IN (0, 1)),
    ports TEXT NOT NULL CHECK (ports IN ('observed', 'none', 'unknown')),
    mounts TEXT NOT NULL CHECK (mounts IN ('bind', 'named-volume', 'none', 'secret-only', 'unknown')),
    network TEXT NOT NULL CHECK (network IN ('observed', 'host', 'none', 'unknown')),
    last_seen_at TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;
`

export function migrationChecksum(version: number, name: string, definition: string): string {
  return createHash('sha256').update(`${version}\0${name}\0${definition}`).digest('hex')
}

export const databaseMigrations: readonly Migration[] = [
  {
    version: 1,
    name: 'bootstrap infrastructure metadata',
    checksum: migrationChecksum(1, 'bootstrap infrastructure metadata', bootstrapFingerprint),
    apply(connection: Database.Database) {
      connection.exec(bootstrapSchemaSql)
      const insert = connection.prepare(
        'INSERT INTO application_metadata (key, value) VALUES (?, ?)',
      )
      insert.run('installation_id', randomUUID())
      insert.run('created_at', new Date().toISOString())
    },
  },
  {
    version: 2,
    name: 'normalized inventory schema',
    checksum: migrationChecksum(2, 'normalized inventory schema', inventoryFingerprint),
    apply(connection: Database.Database) {
      connection.exec(inventorySchemaSql)
      connection
        .prepare('INSERT INTO application_metadata (key, value) VALUES (?, ?)')
        .run('inventory_revision', '0')
    },
  },
  {
    version: 3,
    name: 'legacy migration receipt',
    checksum: migrationChecksum(3, 'legacy migration receipt', legacyMigrationReceiptSchemaSql),
    apply(connection: Database.Database) {
      connection.exec(legacyMigrationReceiptSchemaSql)
    },
  },
  {
    version: 4,
    name: 'Portainer import provenance',
    checksum: migrationChecksum(4, 'Portainer import provenance', portainerProvenanceSchemaSql),
    apply(connection: Database.Database) {
      connection.exec(portainerProvenanceSchemaSql)
    },
  },
  {
    version: 5,
    name: 'Portainer reconciliation state',
    checksum: migrationChecksum(5, 'Portainer reconciliation state', portainerSyncSchemaSql),
    apply(connection: Database.Database) {
      connection.exec(portainerSyncSchemaSql)
    },
  },
] as const

export interface StackMapDatabase {
  connection: Database.Database
  checkpointAndClose: () => void
  installationId: () => string
  schemaVersion: () => number
}

export function openDatabase(filename: string): StackMapDatabase {
  if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), { recursive: true })
  const connection = new Database(filename)

  try {
    connection.pragma('journal_mode = WAL')
    connection.pragma('synchronous = NORMAL')
    connection.pragma('foreign_keys = ON')
    connection.pragma('busy_timeout = 5000')
    runMigrations(connection)
  } catch (error) {
    connection.close()
    throw error
  }

  return {
    connection,
    checkpointAndClose: () => {
      connection.pragma('wal_checkpoint(TRUNCATE)')
      connection.close()
    },
    installationId: () =>
      connection
        .prepare("SELECT value FROM application_metadata WHERE key = 'installation_id'")
        .pluck()
        .get() as string,
    schemaVersion: () =>
      (connection.prepare('SELECT MAX(version) FROM schema_migrations').pluck().get() as number) ?? 0,
  }
}

export function runMigrations(
  connection: Database.Database,
  pendingMigrations: readonly Migration[] = databaseMigrations,
): void {
  connection.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `)
  const appliedRows = connection
    .prepare('SELECT version, checksum FROM schema_migrations ORDER BY version')
    .all() as Array<{ version: number; checksum: string }>
  const applied = new Set(appliedRows.map(({ version }) => version))
  const knownVersions = new Set(pendingMigrations.map((migration) => migration.version))
  const unknownVersions = [...applied].filter((version) => !knownVersions.has(version))
  if (unknownVersions.length > 0) {
    throw new Error(
      `Database contains unsupported migration version(s): ${unknownVersions.join(', ')}`,
    )
  }
  const migrationsByVersion = new Map(
    pendingMigrations.map((migration) => [migration.version, migration]),
  )
  for (const appliedMigration of appliedRows) {
    const currentMigration = migrationsByVersion.get(appliedMigration.version)
    if (currentMigration && currentMigration.checksum !== appliedMigration.checksum) {
      throw new Error(`Checksum mismatch for migration version ${appliedMigration.version}`)
    }
  }

  for (const migration of pendingMigrations) {
    if (applied.has(migration.version)) continue
    connection.transaction(() => {
      migration.apply(connection)
      connection
        .prepare(
          'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
        )
        .run(migration.version, migration.name, migration.checksum, new Date().toISOString())
    })()
  }
}
