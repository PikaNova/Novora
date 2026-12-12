/**
 * Synchronized from PikaNova/Novora-Themes@0d5ee0b.
 * Public boundary between the classroom host and a third-party display
 * template. Keep this contract independent from React and ExamViewModel so a
 * built template can be versioned without exposing application internals.
 *
 * The host owns Novora branding, announcements, system controls, time
 * calculation, permissions, and all side effects. A template only renders the
 * exam dashboard and requests explicitly listed actions.
 */

export const TEMPLATE_API_VERSION = 1 as const;
export const TEMPLATE_PROTOCOL_VERSION = 1 as const;

export type TemplateApiVersion = typeof TEMPLATE_API_VERSION;
export type TemplateProtocolVersion = typeof TEMPLATE_PROTOCOL_VERSION;
export type TemplatePhase = 'empty' | 'before' | 'live' | 'ended';
export type TemplateUrgency = 'normal' | 'warn' | 'critical';
export type TemplateTheme = 'light' | 'dark';
export type TemplateRuntimeStatus = 'starting' | 'ready' | 'failed' | 'stopped';

const TEMPLATE_ACTION_NAMES = ['requestFullscreen', 'exitFullscreen', 'reload'] as const;
export type TemplateActionName = (typeof TEMPLATE_ACTION_NAMES)[number];

export interface TemplateReference {
  /** Immutable local installation reference, not a floating "latest" id. */
  installationId: string;
  templateId: string;
  version: string;
}

export interface TemplateManifest {
  manifestVersion: 1;
  id: string;
  name: string;
  version: string;
  templateApiVersion: TemplateApiVersion;
  entry: string;
  theme: TemplateTheme;
  license: string;
  minNovoraVersion?: string;
  mobileReady: boolean;
  supportsReducedMotion: boolean;
  /** Paths are package-relative and are checked before activation. */
  previews?: string[];
}

/** Data a template may render. No announcement body, branding, token, or user data is included. */
export interface TemplateExamSnapshot {
  masterTitle: string;
  phase: TemplatePhase;
  clock: string;
  dateText: string;
  currentName: string | null;
  startHM: string | null;
  endHM: string | null;
  progressPct: number;
  elapsedText: string;
  remainingText: string;
  countdownText: string;
  nextName: string | null;
  nextStartHM: string | null;
  urgency: TemplateUrgency;
  timeSynced: boolean;
  online: boolean;
}

export interface TemplateHostInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface TemplateHostState {
  runtime: TemplateRuntimeStatus;
  fullscreen: boolean;
  reducedMotion: boolean;
  locale: string;
  timezone: string;
  /** These layers stay outside the iframe and cannot be hidden by templates. */
  brand: { logoVisible: true; watermarkVisible: true };
  systemControls: { announcements: true; templateSwitcher: true; recovery: true };
  safeArea: TemplateHostInsets;
}

export interface TemplateSnapshot {
  protocolVersion: TemplateProtocolVersion;
  sequence: number;
  emittedAt: number;
  exam: TemplateExamSnapshot;
  host: TemplateHostState;
  template: TemplateReference;
  /** The host presents and dismisses the reminder. The template may adapt its layout. */
  reminder?: { active: boolean };
  /** Host-validated presentation settings. Phase 0 uses fixture defaults. */
  config?: Readonly<Record<string, string | number | boolean>>;
}

interface TemplateSessionMessage {
  protocolVersion: TemplateProtocolVersion;
  sessionId: string;
}

export interface TemplateConnectMessage extends TemplateSessionMessage {
  type: 'host.connect';
}

export interface TemplateReadyMessage extends TemplateSessionMessage {
  type: 'template.ready';
}

export interface TemplatePingMessage extends TemplateSessionMessage {
  type: 'host.ping';
  heartbeatId: string;
}

export interface TemplatePongMessage extends TemplateSessionMessage {
  type: 'template.pong';
  heartbeatId: string;
}

export interface TemplateDisposeMessage extends TemplateSessionMessage {
  type: 'host.dispose';
}

export interface TemplateSnapshotMessage extends TemplateSessionMessage {
  type: 'host.snapshot';
  snapshot: TemplateSnapshot;
}

export interface TemplateActionRequest extends TemplateSessionMessage {
  type: 'template.action';
  requestId: string;
  action: TemplateActionName;
}

export type TemplateActionResult =
  | { ok: true; requestId: string; action: TemplateActionName }
  | {
      ok: false;
      requestId: string;
      action: TemplateActionName;
      code: 'not_allowed' | 'unavailable' | 'invalid_request';
    };

export interface TemplateActionResponseMessage extends TemplateSessionMessage {
  type: 'host.action_result';
  result: TemplateActionResult;
}

export type TemplateInboundMessage = TemplateReadyMessage | TemplatePongMessage | TemplateActionRequest;

export type TemplateOutboundMessage =
  | TemplateConnectMessage
  | TemplatePingMessage
  | TemplateDisposeMessage
  | TemplateSnapshotMessage
  | TemplateActionResponseMessage;

export type TemplateMessage = TemplateInboundMessage | TemplateOutboundMessage;

const templateIdPattern = '^[a-z0-9][a-z0-9._-]{2,127}$';
const templateVersionPattern = '^[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?$';
// Disallows empty segments, dot segments, URL syntax and encoded separators.
const packagePathPattern = '^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*/)*[A-Za-z0-9_][A-Za-z0-9_.-]*$';
const entryPathPattern = packagePathPattern.slice(0, -1) + '\\.html$';
const validTemplateId = new RegExp(templateIdPattern);
const validTemplateVersion = new RegExp(templateVersionPattern);
const validPackagePath = new RegExp(packagePathPattern);
const validEntryPath = new RegExp(entryPathPattern);

const manifestRequired = [
  'manifestVersion',
  'id',
  'name',
  'version',
  'templateApiVersion',
  'entry',
  'theme',
  'license',
  'mobileReady',
  'supportsReducedMotion',
] as const;

export const TEMPLATE_MANIFEST_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: [...manifestRequired],
  properties: {
    manifestVersion: { const: 1 },
    id: { type: 'string', pattern: templateIdPattern, maxLength: 128 },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    version: { type: 'string', pattern: templateVersionPattern, maxLength: 64 },
    templateApiVersion: { const: TEMPLATE_API_VERSION },
    entry: { type: 'string', pattern: entryPathPattern, maxLength: 240 },
    theme: { enum: ['light', 'dark'] },
    license: { type: 'string', minLength: 1, maxLength: 80 },
    minNovoraVersion: { type: 'string', pattern: templateVersionPattern, maxLength: 64 },
    mobileReady: { type: 'boolean' },
    supportsReducedMotion: { type: 'boolean' },
    previews: {
      type: 'array',
      maxItems: 8,
      items: { type: 'string', pattern: packagePathPattern, maxLength: 240 },
    },
  },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    (value.length <= maxLength || (value.length <= maxLength * 2 && Array.from(value).length <= maxLength))
  );
}

const hasOwn = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);

export function isTemplateManifest(value: unknown): value is TemplateManifest {
  if (!isRecord(value)) return false;
  const manifest = value;
  const properties = TEMPLATE_MANIFEST_SCHEMA.properties;
  if (Object.keys(manifest).some((key) => !hasOwn(properties, key))) return false;
  if (manifestRequired.some((key) => !hasOwn(manifest, key))) return false;
  return (
    manifest.manifestVersion === 1 &&
    isBoundedString(manifest.id, properties.id.maxLength) &&
    validTemplateId.test(manifest.id) &&
    isBoundedString(manifest.name, properties.name.maxLength) &&
    isBoundedString(manifest.version, properties.version.maxLength) &&
    validTemplateVersion.test(manifest.version) &&
    manifest.templateApiVersion === TEMPLATE_API_VERSION &&
    isBoundedString(manifest.entry, properties.entry.maxLength) &&
    validEntryPath.test(manifest.entry) &&
    (manifest.theme === 'light' || manifest.theme === 'dark') &&
    isBoundedString(manifest.license, properties.license.maxLength) &&
    (!hasOwn(manifest, 'minNovoraVersion') ||
      (isBoundedString(manifest.minNovoraVersion, properties.minNovoraVersion.maxLength) &&
        validTemplateVersion.test(manifest.minNovoraVersion))) &&
    typeof manifest.mobileReady === 'boolean' &&
    typeof manifest.supportsReducedMotion === 'boolean' &&
    (!hasOwn(manifest, 'previews') ||
      (Array.isArray(manifest.previews) &&
        manifest.previews.length <= properties.previews.maxItems &&
        manifest.previews.every(
          (preview) => isBoundedString(preview, properties.previews.items.maxLength) && validPackagePath.test(preview),
        )))
  );
}

export function isTemplateActionName(value: unknown): value is TemplateActionName {
  return typeof value === 'string' && (TEMPLATE_ACTION_NAMES as readonly string[]).includes(value);
}

const messageIdSchema = { type: 'string', minLength: 1, maxLength: 128 } as const;
const inboundBase = {
  protocolVersion: { const: TEMPLATE_PROTOCOL_VERSION },
  sessionId: messageIdSchema,
} as const;
const inboundMessages = {
  'template.ready': { ...inboundBase, type: { const: 'template.ready' } },
  'template.pong': { ...inboundBase, type: { const: 'template.pong' }, heartbeatId: messageIdSchema },
  'template.action': {
    ...inboundBase,
    type: { const: 'template.action' },
    requestId: messageIdSchema,
    action: { enum: TEMPLATE_ACTION_NAMES },
  },
} as const;

/** Describes data from the template after transfer of the dedicated MessagePort. */
export const TEMPLATE_INBOUND_MESSAGE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  oneOf: Object.values(inboundMessages).map((properties) => ({
    type: 'object',
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  })),
} as const;

/** Shape validation only. The runtime still owns session, lifecycle and action authorization. */
export function isTemplateInboundMessage(value: unknown): value is TemplateInboundMessage {
  if (
    !isRecord(value) ||
    value.protocolVersion !== TEMPLATE_PROTOCOL_VERSION ||
    !isBoundedString(value.sessionId, messageIdSchema.maxLength)
  ) {
    return false;
  }
  const type = value.type;
  if (type !== 'template.ready' && type !== 'template.pong' && type !== 'template.action') return false;
  const properties = inboundMessages[type] as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length !== Object.keys(properties).length || keys.some((key) => !hasOwn(properties, key))) return false;

  if (type === 'template.pong') return isBoundedString(value.heartbeatId, messageIdSchema.maxLength);
  if (type === 'template.action') {
    return isTemplateActionName(value.action) && isBoundedString(value.requestId, messageIdSchema.maxLength);
  }
  return true;
}
