'use strict'

// @ts-check

/* Synchronized SQLite adapter owned exclusively by storage-worker.
   Electron main/renderer processes never hold DatabaseSync directly. */

const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { MIGRATIONS, checksum } = require('./schema')
const { StorageError } = require('./protocol')

const DEFAULT_BUSY_TIMEOUT_MS = 5000

function scalar (database, sql) {
  const row = database.prepare(sql).get()
  return row ? Object.values(row)[0] : undefined
}

function rollbackQuietly (database) {
  try { database.exec('ROLLBACK') } catch { /* no active transaction */ }
}

function migrationCatalog (value) {
  const catalog = value === undefined ? MIGRATIONS : value
  if (!Array.isArray(catalog) || catalog.length < 1 || catalog.some((migration, index) =>
    !migration || !Number.isSafeInteger(migration.version) || migration.version !== index + 1 ||
    typeof migration.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(migration.checksum) ||
    typeof migration.sql !== 'string' || migration.sql.length === 0 ||
    checksum(migration.sql) !== migration.checksum)) {
    throw new TypeError('migrations must be a contiguous immutable catalog')
  }
  return catalog
}

function inspectVersion (database, catalog) {
  const version = Number(database.prepare('PRAGMA user_version').get().user_version)
  const hasHistory = database.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'"
  ).get()
  const rows = hasHistory
    ? database.prepare('SELECT version, checksum FROM schema_migrations ORDER BY version').all()
    : []
  const hasTables = database.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"
  ).get()
  if ((!hasHistory && hasTables) || version !== rows.length || version > catalog.length ||
      rows.some((row, index) => row.version !== index + 1 || row.checksum !== catalog[index]?.checksum)) {
    throw new StorageError('SCHEMA_IDENTITY_INVALID')
  }
  return version
}

function applyMigrations (database, now = () => Date.now(), migrations = MIGRATIONS) {
  const catalog = migrationCatalog(migrations)
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY NOT NULL CHECK (version >= 1),
      checksum TEXT NOT NULL CHECK (length(checksum) = 64),
      applied_at INTEGER NOT NULL CHECK (applied_at >= 0)
    ) STRICT;
  `)

  const existing = database.prepare(
    'SELECT version, checksum FROM schema_migrations ORDER BY version'
  ).all()
  const knownVersions = new Set(catalog.map((migration) => migration.version))
  for (const applied of existing) {
    const migration = catalog.find((candidate) => candidate.version === applied.version)
    if (!migration || migration.checksum !== applied.checksum) {
      throw new StorageError('SCHEMA_IDENTITY_INVALID')
    }
  }

  for (const migration of catalog) {
    if (existing.some((applied) => applied.version === migration.version)) continue
    database.exec('BEGIN IMMEDIATE')
    try {
      database.exec(migration.sql)
      if (database.prepare('PRAGMA foreign_key_check').all().length !== 0) {
        throw new Error('migration foreign key check failed')
      }
      database.prepare(
        'INSERT INTO schema_migrations(version, checksum, applied_at) VALUES (?, ?, ?)'
      ).run(migration.version, migration.checksum, now())
      database.exec(`PRAGMA user_version = ${migration.version}`)
      database.exec('COMMIT')
    } catch (error) {
      rollbackQuietly(database)
      throw error
    }
  }

  const userVersion = Number(scalar(database, 'PRAGMA user_version'))
  const expectedVersion = catalog[catalog.length - 1].version
  if (userVersion !== expectedVersion) {
    throw new StorageError('SCHEMA_IDENTITY_INVALID')
  }
  const unexpected = existing.filter((applied) => !knownVersions.has(applied.version))
  if (unexpected.length > 0) throw new StorageError('SCHEMA_IDENTITY_INVALID')
}

function openSubtitleDatabase (databasePath, options = {}) {
  if (typeof databasePath !== 'string' || !path.isAbsolute(databasePath)) {
    throw new TypeError('databasePath must be absolute')
  }
  const busyTimeoutMs = Number.isInteger(options.busyTimeoutMs)
    ? options.busyTimeoutMs
    : DEFAULT_BUSY_TIMEOUT_MS
  if (busyTimeoutMs < 1 || busyTimeoutMs > 60000) {
    throw new RangeError('busyTimeoutMs must be between 1 and 60000')
  }

  fs.mkdirSync(path.dirname(databasePath), { recursive: true })
  const database = new DatabaseSync(databasePath)
  try {
    database.exec('PRAGMA foreign_keys = ON')
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    const journalMode = String(scalar(database, 'PRAGMA journal_mode = WAL')).toLowerCase()
    if (journalMode !== 'wal') throw new Error(`WAL unavailable (journal_mode=${journalMode})`)
    const catalog = migrationCatalog(options.migrations)
    inspectVersion(database, catalog)
    applyMigrations(database, options.now, catalog)
    if (Number(scalar(database, 'PRAGMA foreign_keys')) !== 1) {
      throw new Error('foreign_keys pragma is not enabled')
    }
    return database
  } catch (error) {
    try { database.close() } catch { /* best effort */ }
    throw error
  }
}

module.exports = {
  DEFAULT_BUSY_TIMEOUT_MS,
  applyMigrations,
  inspectVersion,
  migrationCatalog,
  openSubtitleDatabase,
  rollbackQuietly,
  scalar
}
