import assert from 'node:assert/strict';
import test from 'node:test';
import { PERMISSION_GROUPS, PERMISSION_META, ROLE_MODULES, moduleLevel } from '../src/constants/permissions.js';
import { ALL_PERMISSIONS, ALL_SCOPE_ONLY_PERMISSIONS, PERMISSION_CATALOG } from '../src/shared/permissionCatalog.js';
import {
  ALL_PERMISSIONS as SERVER_PERMISSIONS,
  ALL_SCOPE_ONLY_PERMISSIONS as SERVER_ALL_SCOPE_ONLY,
} from '../src/shared/permissionRules.js';

test('permission directory is unique and drives the server allowlist', () => {
  const ids = PERMISSION_CATALOG.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ALL_PERMISSIONS, ids);
  assert.deepEqual(SERVER_PERMISSIONS, ids);
});

test('every permission has one role-matrix module, a group, and display metadata', () => {
  const matrixIds = ROLE_MODULES.flatMap((module) => [...module.read, ...module.manage]);
  assert.equal(new Set(matrixIds).size, matrixIds.length);
  assert.deepEqual([...matrixIds].sort(), [...ALL_PERMISSIONS].sort());

  for (const permission of ALL_PERMISSIONS) {
    assert.ok(
      PERMISSION_GROUPS.some((group) => permission.startsWith(group.prefix)),
      permission,
    );
    assert.ok(PERMISSION_META[permission]?.label, permission);
    assert.ok(PERMISSION_META[permission]?.description, permission);
  }
});

test('scope restrictions are derived from the directory without changing existing policy', () => {
  assert.deepEqual(ALL_SCOPE_ONLY_PERMISSIONS, [
    'school.grade_manage',
    'schedule.mode_edit',
    'schedule.conflict_edit',
    'settings.edit',
    'initialization.run',
  ]);
  assert.deepEqual(SERVER_ALL_SCOPE_ONLY, ALL_SCOPE_ONLY_PERMISSIONS);
});

test('wildcard permissions show full access in every role matrix module', () => {
  for (const module of ROLE_MODULES)
    assert.equal(moduleLevel(['*'], module), module.manage.length ? 'manage' : 'read', module.id);
});
