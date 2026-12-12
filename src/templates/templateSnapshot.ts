// Synchronized from PikaNova/Novora-Themes@0d5ee0b; keep its public snapshot contract aligned.
import {
  TEMPLATE_PROTOCOL_VERSION,
  type TemplateExamSnapshot,
  type TemplateHostInsets,
  type TemplateReference,
  type TemplateRuntimeStatus,
  type TemplateSnapshot,
} from '../shared/templateContracts.js';

interface TemplateSnapshotOptions {
  sequence: number;
  emittedAt: number;
  runtime: TemplateRuntimeStatus;
  fullscreen: boolean;
  reducedMotion: boolean;
  timezone: string;
  safeArea?: TemplateHostInsets;
  template: TemplateReference;
}

export function formatTemplateDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  return [Math.floor(safe / 3600), Math.floor((safe % 3600) / 60), safe % 60]
    .map((value) => String(value).padStart(2, '0'))
    .join(':');
}

export function createTemplateSnapshot(exam: TemplateExamSnapshot, options: TemplateSnapshotOptions): TemplateSnapshot {
  return {
    protocolVersion: TEMPLATE_PROTOCOL_VERSION,
    sequence: options.sequence,
    emittedAt: options.emittedAt,
    exam,
    host: {
      runtime: options.runtime,
      fullscreen: options.fullscreen,
      reducedMotion: options.reducedMotion,
      locale: 'zh-CN',
      timezone: options.timezone,
      brand: { logoVisible: true, watermarkVisible: true },
      systemControls: { announcements: true, templateSwitcher: true, recovery: true },
      safeArea: options.safeArea ?? { top: 0, right: 0, bottom: 0, left: 0 },
    },
    template: options.template,
  };
}
