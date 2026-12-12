import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearTemplateSelection,
  getTemplateSelection,
  isPhaseZeroManifest,
  PHASE_ZERO_REFERENCE,
  setTemplateSelection,
  type TemplateSelectionStore,
} from '../src/templates/templateHostCatalog.js';

class MemoryStorage implements TemplateSelectionStore {
  private values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

test('template selection is opt-in, fixed to the official immutable version, and clearable', () => {
  const storage = new MemoryStorage();
  assert.equal(getTemplateSelection(storage), null);
  setTemplateSelection(storage);
  assert.deepEqual(getTemplateSelection(storage), PHASE_ZERO_REFERENCE);
  clearTemplateSelection(storage);
  assert.equal(getTemplateSelection(storage), null);
});

test('template selection rejects unknown ids and floating or modified versions', () => {
  const storage = new MemoryStorage();
  for (const selection of [
    { ...PHASE_ZERO_REFERENCE, version: 'latest' },
    { ...PHASE_ZERO_REFERENCE, version: '1.0.1' },
    { ...PHASE_ZERO_REFERENCE, templateId: 'third-party.template' },
    { ...PHASE_ZERO_REFERENCE, installationId: 'other-installation' },
  ]) {
    storage.setItem('novora-template-selection-v1', JSON.stringify(selection));
    assert.equal(getTemplateSelection(storage), null);
  }
});

test('Phase Zero manifest validation requires its pinned template and API versions', () => {
  const manifest = {
    manifestVersion: 1,
    id: PHASE_ZERO_REFERENCE.templateId,
    name: '教室时序',
    version: PHASE_ZERO_REFERENCE.version,
    templateApiVersion: 1,
    entry: 'index.html',
    theme: 'dark',
    license: 'MIT',
    mobileReady: true,
    supportsReducedMotion: true,
  };
  assert.equal(isPhaseZeroManifest(manifest), true);
  assert.equal(isPhaseZeroManifest({ ...manifest, version: 'latest' }), false);
  assert.equal(isPhaseZeroManifest({ ...manifest, templateApiVersion: 2 }), false);
});
