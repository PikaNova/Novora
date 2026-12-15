import { getInstanceId, resetInstanceId } from './telemetry';
import { fetchWithTimeout } from './fetchWithTimeout';
import { runQueued } from './syncQueue';
import { authHeaders, deviceAuthHeaders } from './auth/session';
import {
  parseDeviceBinding,
  parseDeviceBindingInfo,
  parseDeviceCommand,
  parseDeviceSetupConflict,
  parsePluginBindingInfo,
  type DeviceBinding,
  type DeviceBindingInfo,
  type DeviceCommand,
  type DeviceHeartbeatInput,
  type DeviceSetupConflict,
  type PluginBindingInfo,
} from '../shared/deviceContracts';
import { parseExamVersion } from '../shared/examContracts';
import type { DevicePairingCodeInfo, DevicePairingSettings } from '../shared/devicePairing';
import type { SchoolClass, SchoolGrade } from '../types/school';
import { normalizeGrades, normalizeClasses } from '../utils/settings/school';

const API_URL = '/api/exams';
const CLASS_CHOICE_KEY = 'exam_board_class_choice_confirmed';
const BINDING_CACHE_KEY = 'exam_board_device_binding_cache';
const DEVICE_PURPOSE_KEY = 'exam_board_device_purpose_confirmed';
const PENDING_MANAGEMENT_SETUP_KEY = 'novora_pending_management_setup';
const DEVICE_CREDENTIAL_KEY = 'novora_device_credential_v1';
let heartbeatInFlight = false;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function errorMessage(value: unknown, fallback: string): string {
  const message = asRecord(value).error;
  return typeof message === 'string' && message ? message : fallback;
}

export type { DeviceBinding, DeviceBindingInfo, DeviceCommand, DeviceSetupConflict, PluginBindingInfo };

export function getDeviceCredential(): string {
  try {
    return localStorage.getItem(DEVICE_CREDENTIAL_KEY) || '';
  } catch {
    return '';
  }
}

function storeDeviceCredential(value: unknown): void {
  if (typeof value !== 'string' || !value.startsWith('dv1.')) throw new Error('服务器未返回有效设备凭据');
  try {
    localStorage.setItem(DEVICE_CREDENTIAL_KEY, value);
    if (localStorage.getItem(DEVICE_CREDENTIAL_KEY) !== value) throw new Error('storage unavailable');
  } catch {
    throw new Error('无法保存设备凭据，请允许浏览器使用本地存储后重新配对');
  }
}

export async function pairDeviceWithCode(code: string): Promise<{ binding: DeviceBinding }> {
  const probe = 'novora_pairing_storage_probe';
  try {
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
  } catch {
    throw new Error('无法保存设备凭据，请先允许浏览器使用本地存储');
  }
  const response = await fetchWithTimeout(
    API_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...deviceAuthHeaders(getDeviceCredential()) },
      body: JSON.stringify({ action: 'device-pair', instanceId: getInstanceId(), code: code.trim() }),
    },
    15_000,
  );
  const source = asRecord(await response.json().catch(() => null));
  if (!response.ok) {
    if (source.code === 'DEVICE_IDENTITY_INVALID') throw new Error('设备身份校验失败，请刷新页面后重试。');
    throw new Error(errorMessage(source, '设备配对失败'));
  }
  const binding = parseDeviceBinding(source.binding);
  if (!binding || binding.revoked || binding.isManagement || !binding.classId)
    throw new Error('服务器返回了无效的设备配对信息');
  storeDeviceCredential(source.deviceCredential);
  if (!getDeviceCredential()) throw new Error('无法在此设备保存配对凭据，请检查浏览器存储权限后重试');
  cacheDeviceBinding(binding);
  clearPendingManagementSetup();
  markClassChoiceConfirmed();
  markDevicePurposeConfirmed();
  return { binding };
}

export async function createDevicePairingCode(
  gradeId: string,
  classId: string,
): Promise<{ code: string; expiresAt: number }> {
  const { response, data } = await sendWithRateLimitRetry(() =>
    fetchWithTimeout(
      API_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ action: 'device-pairing-code', gradeId, classId }),
      },
      15_000,
    ),
  );
  const source = asRecord(data);
  if (!response.ok) throw new Error(errorMessage(source, '配对码生成失败'));
  if (typeof source.code !== 'string' || !source.code) throw new Error('服务器未返回有效配对码');
  return { code: source.code, expiresAt: Number(source.expiresAt) };
}

export async function createDevicePairingCodes(classIds: string[]): Promise<DevicePairingCodeInfo[]> {
  const { response, data } = await sendWithRateLimitRetry(() =>
    fetchWithTimeout(
      API_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ action: 'device-pairing-code', classIds }),
      },
      20_000,
    ),
  );
  const source = asRecord(data);
  if (!response.ok) throw new Error(errorMessage(source, '批量生成配对码失败'));
  return Array.isArray(source.codes) ? (source.codes as DevicePairingCodeInfo[]) : [];
}

export async function fetchDevicePairingCodes(): Promise<DevicePairingSettings & { codes: DevicePairingCodeInfo[] }> {
  const response = await fetchWithTimeout(
    `${API_URL}?action=device-pairing-codes`,
    { cache: 'no-store', headers: authHeaders() },
    15_000,
  );
  const source = asRecord(await response.json().catch(() => null));
  if (!response.ok) throw new Error(errorMessage(source, '配对码状态刷新失败'));
  return {
    enabled: source.enabled === true,
    allowDeviceReplacement: source.allowDeviceReplacement === true,
    allowDirectBindingReplacement: source.allowDirectBindingReplacement === true,
    expiresInMinutes: Number(source.expiresInMinutes) || 10,
    codes: Array.isArray(source.codes) ? (source.codes as DevicePairingCodeInfo[]) : [],
  };
}

export async function manageDevicePairingCodes(
  ids: string[],
  operation: 'enable' | 'disable' | 'delete',
): Promise<void> {
  const response = await fetchWithTimeout(
    API_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ action: 'device-pairing-codes', ids, operation }),
    },
    15_000,
  );
  const source = asRecord(await response.json().catch(() => null));
  if (!response.ok) throw new Error(errorMessage(source, '配对码操作失败'));
}

export async function fetchDevicePairingSettings(): Promise<DevicePairingSettings> {
  const response = await fetchWithTimeout(`${API_URL}?action=device-pairing-settings`, {}, 15_000);
  const source = asRecord(await response.json().catch(() => null));
  if (!response.ok) throw new Error(errorMessage(source, '无法读取设备配对设置'));
  return {
    enabled: source.enabled === true,
    expiresInMinutes: Number(source.expiresInMinutes) || 10,
    allowDeviceReplacement: source.allowDeviceReplacement === true,
    allowDirectBindingReplacement: source.allowDirectBindingReplacement === true,
  };
}

export async function updateDevicePairingSettings(
  settings: Omit<DevicePairingSettings, 'allowDeviceReplacement' | 'allowDirectBindingReplacement'> & {
    allowDeviceReplacement?: boolean;
    allowDirectBindingReplacement?: boolean;
  },
): Promise<DevicePairingSettings> {
  const response = await fetchWithTimeout(
    API_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ action: 'device-pairing-settings', ...settings }),
    },
    15_000,
  );
  const source = asRecord(await response.json().catch(() => null));
  if (!response.ok) throw new Error(errorMessage(source, '保存设备配对设置失败'));
  return {
    enabled: source.enabled === true,
    allowDeviceReplacement: source.allowDeviceReplacement === true,
    allowDirectBindingReplacement: source.allowDirectBindingReplacement === true,
    expiresInMinutes: Number(source.expiresInMinutes) || settings.expiresInMinutes,
  };
}

export type DeviceBindingStatus =
  | { state: 'confirmed'; binding: DeviceBinding; gradeName: string; className: string }
  | { state: 'unbound' | 'identity-invalid'; binding: null };

// This read does not mutate the cache: the caller must discard stale responses before applying them.
export async function fetchCurrentDeviceBinding(): Promise<DeviceBindingStatus> {
  const credential = getDeviceCredential();
  if (!credential) return { state: 'unbound', binding: null };
  const response = await fetchWithTimeout(
    `${API_URL}?action=device-binding-status&instanceId=${encodeURIComponent(getInstanceId())}`,
    { cache: 'no-store', headers: deviceAuthHeaders(credential) },
    12_000,
  );
  const source = asRecord(await response.json().catch(() => null));
  if (credential !== getDeviceCredential()) throw new Error('设备身份已变化，请重新刷新状态');
  if ((response.status === 401 || response.status === 403) && source.code === 'DEVICE_IDENTITY_INVALID')
    return { state: 'identity-invalid', binding: null };
  if (!response.ok) throw new Error(errorMessage(source, '无法同步本机绑定状态'));
  const binding = parseDeviceBinding(source.binding);
  if (!binding) throw new Error('服务器返回了无效的绑定状态');
  return {
    state: 'confirmed',
    binding,
    gradeName: typeof source.gradeName === 'string' ? source.gradeName : '',
    className: typeof source.className === 'string' ? source.className : '',
  };
}

export async function fetchDeviceBindingOptions(): Promise<{
  grades: SchoolGrade[];
  classes: SchoolClass[];
  occupiedClassIds: string[];
}> {
  const response = await fetchWithTimeout(
    `${API_URL}?action=device-binding-options&instanceId=${encodeURIComponent(getInstanceId())}`,
    { cache: 'no-store' },
    12_000,
  );
  const source = asRecord(await response.json().catch(() => null));
  if (!response.ok) throw new Error(errorMessage(source, '班级选择暂不可用'));
  const grades = normalizeGrades(source.grades);
  return {
    grades,
    classes: normalizeClasses(source.classes, grades),
    occupiedClassIds: Array.isArray(source.occupiedClassIds)
      ? source.occupiedClassIds.filter((id: unknown): id is string => typeof id === 'string')
      : [],
  };
}

async function sendWithRateLimitRetry(send: () => Promise<Response>): Promise<{ response: Response; data: unknown }> {
  let response = await send();
  let data = await response.json().catch(() => null);
  if (response.status === 429 && asRecord(data).code === 'RATE_LIMITED') {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    response = await send();
    data = await response.json().catch(() => null);
  }
  return { response, data };
}

export type DeviceBindingSaveResult =
  | { ok: true; binding: DeviceBinding; replaced: boolean }
  | { ok: false; code?: string; uncertain?: boolean; conflict?: DeviceSetupConflict; error: string };
export type DeviceRoleUpdateResult =
  | { ok: true; binding: DeviceBinding; replaced: boolean }
  | { ok: false; conflict?: DeviceSetupConflict; error: string };

export function markPendingManagementSetup(): void {
  try {
    sessionStorage.setItem(PENDING_MANAGEMENT_SETUP_KEY, 'true');
  } catch {
    /* ignore */
  }
}

export function clearPendingManagementSetup(): void {
  try {
    sessionStorage.removeItem(PENDING_MANAGEMENT_SETUP_KEY);
  } catch {
    /* ignore */
  }
}

export function hasPendingManagementSetup(): boolean {
  try {
    return sessionStorage.getItem(PENDING_MANAGEMENT_SETUP_KEY) === 'true';
  } catch {
    return false;
  }
}

export async function fetchOccupiedClassIds(): Promise<string[]> {
  const response = await fetchWithTimeout(
    `${API_URL}?action=device-binding-options&instanceId=${encodeURIComponent(getInstanceId())}`,
    { cache: 'no-store', headers: authHeaders() },
    12_000,
  );
  const data = await response.json().catch(() => null);
  const source = asRecord(data);
  if (!response.ok) throw new Error(errorMessage(source, '班级绑定状态加载失败'));
  return Array.isArray(source.occupiedClassIds)
    ? source.occupiedClassIds.filter((value: unknown): value is string => typeof value === 'string')
    : [];
}
export async function setupManagedDevice(input: {
  bindManagement: boolean;
  gradeId?: string;
  classId?: string;
  replaceExisting?: boolean;
}): Promise<{ conflict?: DeviceSetupConflict }> {
  const { response, data } = await sendWithRateLimitRetry(() =>
    runQueued(
      () =>
        fetchWithTimeout(
          API_URL,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({ action: 'managed-device-setup', instanceId: getInstanceId(), ...input }),
          },
          20_000,
        ),
      { priority: 'high' },
    ),
  );
  const source = asRecord(data);
  if (response.status === 409 && source.code === 'CLASS_DEVICE_EXISTS')
    return { conflict: parseDeviceSetupConflict(source.existing) ?? undefined };
  if (!response.ok) throw new Error(errorMessage(source, '设备登记失败'));
  storeDeviceCredential(source.deviceCredential);
  if (input.bindManagement) {
    cacheDeviceBinding({ gradeId: '', classId: '', revoked: false, isManagement: true });
    clearPendingManagementSetup();
    markDevicePurposeConfirmed();
    clearClassChoiceConfirmation();
  } else if (input.gradeId && input.classId) {
    cacheDeviceBinding({ gradeId: input.gradeId, classId: input.classId, revoked: false, isManagement: false });
    clearPendingManagementSetup();
    markClassChoiceConfirmed();
    markDevicePurposeConfirmed();
  }
  return {};
}

export async function updateDeviceRole(input: {
  instanceId: string;
  targetRole: 'management' | 'class-terminal';
  gradeId?: string;
  classId?: string;
  replaceExisting?: boolean;
}): Promise<DeviceRoleUpdateResult> {
  try {
    const { response, data } = await sendWithRateLimitRetry(() =>
      runQueued(
        () =>
          fetchWithTimeout(
            API_URL,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeaders() },
              body: JSON.stringify({ action: 'device-role-update', ...input }),
            },
            20_000,
          ),
        { priority: 'high' },
      ),
    );
    const source = asRecord(data);
    const conflict =
      response.status === 409 && source.code === 'CLASS_DEVICE_EXISTS'
        ? parseDeviceSetupConflict(source.existing)
        : null;
    if (conflict)
      return {
        ok: false,
        conflict,
        error: errorMessage(source, '该班级已有考试端'),
      };
    if (!response.ok) return { ok: false, error: errorMessage(source, '设备角色转换失败') };
    const binding = parseDeviceBinding(source.binding);
    if (!binding) return { ok: false, error: '服务器返回了无效的设备绑定' };
    if (input.instanceId === getInstanceId()) {
      cacheDeviceBinding(binding);
      clearPendingManagementSetup();
      markDevicePurposeConfirmed();
      if (binding.isManagement) clearClassChoiceConfirmation();
      else markClassChoiceConfirmed();
    }
    return { ok: true, binding, replaced: source.replaced === true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '设备角色转换失败，请检查网络后重试' };
  }
}

export function hasConfirmedClassChoice(): boolean {
  try {
    return localStorage.getItem(CLASS_CHOICE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function markClassChoiceConfirmed(): void {
  try {
    localStorage.setItem(CLASS_CHOICE_KEY, 'true');
  } catch {
    /* ignore */
  }
}

export function clearClassChoiceConfirmation(): void {
  try {
    localStorage.removeItem(CLASS_CHOICE_KEY);
  } catch {
    /* ignore */
  }
}

export function hasConfirmedDevicePurpose(): boolean {
  try {
    return !!getDeviceCredential() && localStorage.getItem(DEVICE_PURPOSE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function markDevicePurposeConfirmed(): void {
  try {
    localStorage.setItem(DEVICE_PURPOSE_KEY, 'true');
  } catch {
    /* ignore */
  }
}

export function clearDevicePurposeConfirmation(): void {
  try {
    localStorage.removeItem(DEVICE_PURPOSE_KEY);
  } catch {
    /* ignore */
  }
}

export function getClassBindingInstanceId(): string {
  return getInstanceId();
}

export function getCachedDeviceBinding(): DeviceBinding | null | undefined {
  try {
    if (!getDeviceCredential()) return null;
    const cached = JSON.parse(localStorage.getItem(BINDING_CACHE_KEY) || 'null');
    if (!cached || cached.instanceId !== getInstanceId()) return undefined;
    return cached.binding === null ? null : (cached.binding as DeviceBinding);
  } catch {
    return undefined;
  }
}

export function cacheDeviceBinding(binding: DeviceBinding | null): void {
  try {
    localStorage.setItem(
      BINDING_CACHE_KEY,
      JSON.stringify({ instanceId: getInstanceId(), binding, checkedAt: Date.now() }),
    );
  } catch {
    /* ignore */
  }
  if (binding?.revoked) {
    clearClassChoiceConfirmation();
    clearDevicePurposeConfirmation();
  }
}

export function resetStaleDeviceIdentity(): void {
  try {
    localStorage.removeItem(DEVICE_CREDENTIAL_KEY);
    localStorage.removeItem(BINDING_CACHE_KEY);
    localStorage.removeItem(CLASS_CHOICE_KEY);
    localStorage.removeItem(DEVICE_PURPOSE_KEY);
  } catch {
    /* cache may be unavailable */
  }
  clearPendingManagementSetup();
  resetInstanceId();
}

export async function saveDeviceBinding(gradeId: string, classId: string): Promise<DeviceBindingSaveResult> {
  try {
    const { response, data } = await sendWithRateLimitRetry(() =>
      runQueued(
        () =>
          fetchWithTimeout(
            API_URL,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...deviceAuthHeaders(getDeviceCredential()) },
              body: JSON.stringify({
                action: 'device-binding',
                instanceId: getInstanceId(),
                gradeId,
                classId,
              }),
            },
            20_000,
          ),
        { priority: 'high' },
      ),
    );
    const source = asRecord(data);
    const conflict =
      response.status === 409 && source.code === 'CLASS_DEVICE_EXISTS'
        ? parseDeviceSetupConflict(source.existing)
        : null;
    if (conflict)
      return {
        ok: false,
        conflict,
        code: 'CLASS_DEVICE_EXISTS',
        error: errorMessage(source, '该班级已绑定其他考试端'),
      };
    if (!response.ok)
      return {
        ok: false,
        code: typeof source.code === 'string' ? source.code : undefined,
        error: errorMessage(source, '班级绑定失败'),
      };
    storeDeviceCredential(source.deviceCredential);
    const binding = parseDeviceBinding(source.binding);
    if (!binding || binding.revoked || binding.isManagement || !binding.classId)
      throw new Error('服务器返回了无效的班级绑定信息');
    cacheDeviceBinding(binding);
    clearPendingManagementSetup();
    markClassChoiceConfirmed();
    markDevicePurposeConfirmed();
    return { ok: true, binding, replaced: source.replaced === true };
  } catch (error) {
    return {
      ok: false,
      uncertain: true,
      error: error instanceof Error ? error.message : '班级绑定失败，请检查网络后重试',
    };
  }
}

export async function fetchDeviceBindings(): Promise<{
  bindings: DeviceBindingInfo[];
  plugins: PluginBindingInfo[];
  truncated: boolean;
}> {
  const response = await fetchWithTimeout(
    `${API_URL}?action=device-bindings&currentInstanceId=${encodeURIComponent(getInstanceId())}`,
    { cache: 'no-store', headers: authHeaders() },
    15_000,
  );
  if (!response.ok)
    throw new Error(
      response.status === 401
        ? '登录状态已失效，请重新进入管理后台'
        : response.status === 403
          ? '当前账号无权查看设备'
          : '设备管理加载失败',
    );
  const data = asRecord(await response.json().catch(() => null));
  return {
    bindings: (Array.isArray(data.bindings) ? data.bindings : [])
      .map(parseDeviceBindingInfo)
      .filter((item): item is DeviceBindingInfo => item !== null),
    plugins: (Array.isArray(data.plugins) ? data.plugins : [])
      .map(parsePluginBindingInfo)
      .filter((item): item is PluginBindingInfo => item !== null),
    truncated: data.truncated === true,
  };
}

export async function revokeDevice(instanceId: string, pluginInstanceIds: string[] = []): Promise<void> {
  const { response, data } = await sendWithRateLimitRetry(() =>
    runQueued(
      () =>
        fetchWithTimeout(
          API_URL,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({ action: 'device-revoke', instanceId, pluginInstanceIds }),
          },
          20_000,
        ),
      { priority: 'high' },
    ),
  );
  const source = asRecord(data);
  if (!response.ok)
    throw new Error(
      response.status === 401
        ? '登录状态已失效'
        : response.status === 403
          ? '当前账号无权删除此设备'
          : errorMessage(source, '删除设备失败'),
    );
}

export async function sendDeviceCommand(
  instanceId: string,
  commandAction: DeviceCommand['action'],
  minutes?: number,
): Promise<{
  /** 目标设备当时是否在线；离线时指令会保留到设备上线（最多 24 小时）。 */
  deviceOnline: boolean;
  /** 离线时的说明文案（由服务端给出）。 */
  deliveryHint: string;
}> {
  const { response, data } = await sendWithRateLimitRetry(() =>
    runQueued(
      () =>
        fetchWithTimeout(
          API_URL,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({ action: 'device-command', instanceId, commandAction, minutes }),
          },
          20_000,
        ),
      { priority: 'high' },
    ),
  );
  const source = asRecord(data);
  if (!response.ok)
    throw new Error(
      response.status === 401
        ? '登录状态已失效'
        : response.status === 403
          ? '当前账号无权管理此设备'
          : errorMessage(source, '临时考试指令发送失败'),
    );
  return {
    deviceOnline: source.deviceOnline !== false,
    deliveryHint: typeof source.deliveryHint === 'string' ? source.deliveryHint : '',
  };
}

export async function sendDeviceHeartbeat(input: DeviceHeartbeatInput): Promise<{
  revoked: boolean;
  pairingRequired?: boolean;
  binding: DeviceBinding | null;
  command: DeviceCommand | null;
  /** 服务端当前考试快照版本号；所有部署都返回。 */
  version?: number;
  /** 仅支持长期缓存版本化快照的部署返回 true。 */
  versionedSnapshotCache?: boolean;
  timeControl?: { revision: number; offsetMs: number; syncRequestId: string; syncRequestedAt: number };
}> {
  if (heartbeatInFlight) return { revoked: false, binding: null, command: null };
  heartbeatInFlight = true;
  try {
    const response = await fetchWithTimeout(
      API_URL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...deviceAuthHeaders(getDeviceCredential()),
        },
        body: JSON.stringify({ action: 'device-heartbeat', instanceId: getInstanceId(), ...input }),
      },
      8_000,
    );
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        try {
          localStorage.removeItem(DEVICE_CREDENTIAL_KEY);
        } catch {
          /* cache may be unavailable */
        }
        cacheDeviceBinding({ gradeId: '', classId: '', revoked: true, isManagement: false });
        window.dispatchEvent(new CustomEvent('exam-board:device-pair-required'));
        window.dispatchEvent(new CustomEvent('exam-board:device-revoked'));
        return { revoked: false, pairingRequired: true, binding: null, command: null };
      }
      return { revoked: false, binding: null, command: null };
    }
    const data = asRecord(await response.json().catch(() => null));
    if (data.revoked === true) {
      if (hasPendingManagementSetup()) return { revoked: true, binding: null, command: null };
      cacheDeviceBinding({ gradeId: '', classId: '', revoked: true, isManagement: false });
      window.dispatchEvent(new CustomEvent('exam-board:device-revoked'));
      return {
        revoked: true,
        binding: { gradeId: '', classId: '', revoked: true, isManagement: false },
        command: null,
      };
    }
    const binding = data.binding == null ? null : parseDeviceBinding(data.binding);
    if (binding) {
      const previous = getCachedDeviceBinding();
      const changed =
        !previous ||
        previous.revoked ||
        previous.gradeId !== binding.gradeId ||
        previous.classId !== binding.classId ||
        previous.isManagement !== binding.isManagement;
      if (changed) {
        cacheDeviceBinding(binding);
        markDevicePurposeConfirmed();
        if (binding.isManagement) clearClassChoiceConfirmation();
        else if (binding.classId) markClassChoiceConfirmed();
        window.dispatchEvent(new CustomEvent('exam-board:binding-updated', { detail: binding }));
      }
    }
    const command = parseDeviceCommand(data.command);
    const version = parseExamVersion(data.version);
    const versionedSnapshotCache =
      typeof data.versionedSnapshotCache === 'boolean' ? data.versionedSnapshotCache : undefined;
    const control = asRecord(data.timeControl);
    const revision = Number(control.revision);
    const offsetMs = Number(control.offsetMs);
    const timeControl =
      Number.isFinite(revision) && Number.isFinite(offsetMs)
        ? {
            revision,
            offsetMs,
            syncRequestId: typeof control.syncRequestId === 'string' ? control.syncRequestId : '',
            syncRequestedAt: Number(control.syncRequestedAt) || 0,
          }
        : undefined;
    return {
      revoked: false,
      binding,
      command,
      ...(version > 0 ? { version } : {}),
      ...(versionedSnapshotCache === undefined ? {} : { versionedSnapshotCache }),
      ...(timeControl ? { timeControl } : {}),
    };
  } catch {
    return { revoked: false, binding: null, command: null };
  } finally {
    heartbeatInFlight = false;
  }
}
