import { isTemplateManifest, type TemplateManifest, type TemplateReference } from '../shared/templateContracts.js';

export const PHASE_ZERO_TEMPLATE = {
  id: 'novora.phase-zero',
  version: '1.0.0',
  installationId: 'official-phase-zero-1.0.0',
  manifestUrl: '/templates/phase-zero/1.0.0/manifest.json',
  entryUrl: '/templates/phase-zero/1.0.0/index.html',
} as const;

export const PHASE_ZERO_REFERENCE: TemplateReference = {
  installationId: PHASE_ZERO_TEMPLATE.installationId,
  templateId: PHASE_ZERO_TEMPLATE.id,
  version: PHASE_ZERO_TEMPLATE.version,
};

export function isPhaseZeroManifest(value: unknown): value is TemplateManifest {
  if (!isTemplateManifest(value)) return false;
  const manifest = value as Partial<TemplateManifest>;
  return (
    manifest.manifestVersion === 1 &&
    manifest.id === PHASE_ZERO_TEMPLATE.id &&
    manifest.version === PHASE_ZERO_TEMPLATE.version &&
    manifest.templateApiVersion === 1 &&
    manifest.entry === 'index.html'
  );
}

export interface TemplateSelectionStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const TEMPLATE_SELECTION_KEY = 'novora-template-selection-v1';

function getStorage(storage?: TemplateSelectionStore): TemplateSelectionStore | undefined {
  return storage ?? (typeof localStorage === 'undefined' ? undefined : localStorage);
}

export function getTemplateSelection(storage?: TemplateSelectionStore): TemplateReference | null {
  try {
    const raw = getStorage(storage)?.getItem(TEMPLATE_SELECTION_KEY);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const selection = value as Partial<TemplateReference>;
    if (
      selection.templateId !== PHASE_ZERO_TEMPLATE.id ||
      selection.version !== PHASE_ZERO_TEMPLATE.version ||
      selection.installationId !== PHASE_ZERO_TEMPLATE.installationId
    ) {
      return null;
    }
    return PHASE_ZERO_REFERENCE;
  } catch {
    return null;
  }
}

export function setTemplateSelection(storage?: TemplateSelectionStore): void {
  try {
    getStorage(storage)?.setItem(TEMPLATE_SELECTION_KEY, JSON.stringify(PHASE_ZERO_REFERENCE));
  } catch {
    // A blocked or full local store leaves the current session in its prior mode.
  }
}

export function clearTemplateSelection(storage?: TemplateSelectionStore): void {
  try {
    getStorage(storage)?.removeItem(TEMPLATE_SELECTION_KEY);
  } catch {
    // Clearing is best-effort; the built-in design remains the fallback.
  }
}
