import assert from 'node:assert/strict';
import test from 'node:test';
import { Pool } from 'pg';
import { buildSqlText, createDbClient, isNeonEndpoint } from '../api/_dbAdapter.js';

const NEON_URL = 'postgresql://neondb_owner:secret@ep-xxx.aws.neon.tech/neondb?sslmode=require&channel_binding=require';
const LOCAL_URL = 'postgres://novora:novora@db:5432/novora';

test('isNeonEndpoint routes Neon cloud URLs to the neon driver', () => {
  assert.equal(isNeonEndpoint(NEON_URL), true);
  assert.equal(isNeonEndpoint('postgresql://u:p@pg.neon.tech/db'), true);
});

test('isNeonEndpoint routes local Postgres URLs to the pg driver', () => {
  assert.equal(isNeonEndpoint(LOCAL_URL), false);
  assert.equal(isNeonEndpoint('postgresql://u:p@localhost:5432/novora?sslmode=disable'), false);
  assert.equal(isNeonEndpoint(''), false);
});

test('buildSqlText turns tagged-template holes into numbered pg placeholders', () => {
  const strings = ['SELECT * FROM exam_data WHERE id = ', ' AND name = ', ''];
  assert.equal(buildSqlText(strings, [1, 'x']), 'SELECT * FROM exam_data WHERE id = $1 AND name = $2');
  assert.equal(buildSqlText(['SELECT 1'], []), 'SELECT 1');
});

test('createDbClient returns a callable client with transaction for both drivers', () => {
  for (const url of [LOCAL_URL, NEON_URL]) {
    const sql = createDbClient(url);
    assert.equal(typeof sql, 'function');
    assert.equal(typeof sql.transaction, 'function');
  }
});

test('PostgreSQL transaction queries execute serially on their single connection', async () => {
  const originalConnect = Pool.prototype.connect;
  const calls: string[] = [];
  let activeQueries = 0;
  let maxActiveQueries = 0;
  const connection = {
    query: async (text: string) => {
      calls.push(text);
      activeQueries += 1;
      maxActiveQueries = Math.max(maxActiveQueries, activeQueries);
      await new Promise((resolve) => setTimeout(resolve, 1));
      activeQueries -= 1;
      return { rows: [{ text }] };
    },
    release: () => undefined,
  };

  Pool.prototype.connect = (() => Promise.resolve(connection)) as typeof Pool.prototype.connect;
  try {
    const sql = createDbClient(LOCAL_URL);
    const results = await sql.transaction((tx) => [tx`SELECT first`, tx`SELECT second`]);
    assert.deepEqual(calls, ['BEGIN', 'SELECT first', 'SELECT second', 'COMMIT']);
    assert.equal(maxActiveQueries, 1);
    assert.deepEqual(
      results.map((rows) => rows[0]?.text),
      ['SELECT first', 'SELECT second'],
    );
  } finally {
    Pool.prototype.connect = originalConnect;
  }
});

test('PostgreSQL transaction rolls back queued statements after a query rejection', async () => {
  const originalConnect = Pool.prototype.connect;
  const calls: string[] = [];
  const connection = {
    query: async (text: string) => {
      calls.push(text);
      if (text === 'SELECT fail') throw new Error('expected query failure');
      return { rows: [] };
    },
    release: () => undefined,
  };

  Pool.prototype.connect = (() => Promise.resolve(connection)) as typeof Pool.prototype.connect;
  try {
    const sql = createDbClient(LOCAL_URL);
    await assert.rejects(
      sql.transaction((tx) => [tx`SELECT fail`, tx`SELECT queued`]),
      /expected query failure/,
    );
    assert.deepEqual(calls, ['BEGIN', 'SELECT fail', 'ROLLBACK']);
  } finally {
    Pool.prototype.connect = originalConnect;
  }
});
