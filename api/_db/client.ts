// Shared database client entry point for server-side modules.
// Schema ownership stays with each domain migration module; this file only
// resolves and caches the configured SQL client for the warm process.
import { createDbClient, type DbClient } from '../_dbAdapter.js';

let sql: DbClient | null = null;

export function database(): DbClient {
  if (sql) return sql;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  sql = createDbClient(connectionString);
  return sql;
}

export type { DbClient, SqlTx } from '../_dbAdapter.js';
