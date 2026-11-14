import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import test from 'node:test';

test('pairing migration: old records, repeat upgrade, fresh inserts and rollback preserve secrets', async () => {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS pairing_migration_probe CASCADE');
    await client.query('CREATE SCHEMA pairing_migration_probe');
    await client.query('SET search_path TO pairing_migration_probe');
    await client.query(
      readFileSync('migrations/0011_device_credentials.sql', 'utf8').replace(/ALTER TABLE device_instances[^;]+;/g, ''),
    );
    await client.query(
      "INSERT INTO device_pairing_codes(code_hash,created_by,created_at,expires_at) VALUES ('old-secret-hash',1,100,200)",
    );
    const statusUpgrade = readFileSync('migrations/0013_device_pairing_status.sql', 'utf8');
    const displayUpgrade = readFileSync('migrations/0014_device_pairing_code_display.sql', 'utf8');
    await client.query(statusUpgrade);
    await client.query(displayUpgrade);
    const original = await client.query('SELECT code_id, code_encrypted FROM device_pairing_codes');
    assert.ok(original.rows[0].code_id);
    assert.notEqual(original.rows[0].code_id, 'old-secret-hash');
    assert.equal(original.rows[0].code_encrypted, '', 'legacy entries gain no recoverable plaintext');
    await client.query(statusUpgrade);
    await client.query(displayUpgrade);
    assert.deepEqual(
      (await client.query('SELECT code_id, code_encrypted FROM device_pairing_codes')).rows,
      original.rows,
    );
    await client.query(
      "INSERT INTO device_pairing_codes(code_hash,created_by,created_at,expires_at) VALUES ('new-hash-a',1,100,200),('new-hash-b',1,100,200)",
    );
    assert.equal(
      (await client.query('SELECT COUNT(DISTINCT code_id)::int AS count FROM device_pairing_codes')).rows[0].count,
      3,
    );
    await client.query(readFileSync('migrations/0014_rollback_device_pairing_code_display.sql', 'utf8'));
    await client.query(readFileSync('migrations/0013_rollback_device_pairing_status.sql', 'utf8'));
    assert.equal((await client.query('SELECT COUNT(*)::int AS count FROM device_pairing_codes')).rows[0].count, 3);
    await client.query(statusUpgrade);
    await client.query(displayUpgrade);
    assert.equal(
      (await client.query('SELECT COUNT(DISTINCT code_id)::int AS count FROM device_pairing_codes')).rows[0].count,
      3,
    );
  } finally {
    await client.query('SET search_path TO public');
    await client.query('DROP SCHEMA IF EXISTS pairing_migration_probe CASCADE');
    await client.end();
  }
});
