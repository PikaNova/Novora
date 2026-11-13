import { getClassBindingInstanceId, getDeviceCredential } from './classBinding';
import { deviceAuthHeaders } from './auth/session';
import { fetchWithTimeout } from './fetchWithTimeout';

const API_URL = '/api/exams';
let pluginViewerHeartbeatInFlight = false;

export interface PluginPairInfo {
  pluginInstanceId: string;
  expiresAt: number;
  binding: {
    gradeId: string;
    classId: string;
    revoked: boolean;
    isManagement: boolean;
    classTag: string;
  } | null;
}

async function readError(response: Response, fallback: string): Promise<string> {
  const data = await response.json().catch(() => null);
  return typeof data?.error === 'string' ? data.error : fallback;
}

export async function fetchPluginPairInfo(token: string): Promise<PluginPairInfo> {
  const response = await fetchWithTimeout(
    `${API_URL}?action=plugin-pair-info&token=${encodeURIComponent(token)}&viewerInstanceId=${encodeURIComponent(getClassBindingInstanceId())}`,
    { cache: 'no-store', headers: deviceAuthHeaders(getDeviceCredential()) },
    12_000,
  );
  if (!response.ok) throw new Error(await readError(response, '无法读取配对请求'));
  const data = await response.json();
  return {
    pluginInstanceId: String(data.pluginInstanceId ?? ''),
    expiresAt: Number(data.expiresAt ?? 0),
    binding:
      data.binding && typeof data.binding === 'object'
        ? {
            gradeId: String(data.binding.gradeId ?? ''),
            classId: String(data.binding.classId ?? ''),
            revoked: data.binding.revoked === true,
            isManagement: data.binding.isManagement === true,
            classTag: String(data.binding.classTag ?? ''),
          }
        : null,
  };
}

export async function confirmPluginPairing(token: string): Promise<void> {
  const response = await fetchWithTimeout(
    API_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...deviceAuthHeaders(getDeviceCredential()) },
      body: JSON.stringify({
        action: 'plugin-pair-confirm',
        pairToken: token,
        viewerInstanceId: getClassBindingInstanceId(),
      }),
    },
    20_000,
  );
  if (!response.ok) throw new Error(await readError(response, '班级绑定失败'));
}

export function pluginInstanceFromSearch(search: string): string {
  const params = new URLSearchParams(search);
  return params.get('source') === 'classisland' ? (params.get('instanceId') ?? '') : '';
}

export async function sendPluginViewerHeartbeat(pluginInstanceId: string, viewerInstanceId: string): Promise<void> {
  if (!pluginInstanceId) return;
  if (pluginViewerHeartbeatInFlight) return;
  pluginViewerHeartbeatInFlight = true;
  try {
    await fetchWithTimeout(
      API_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...deviceAuthHeaders(getDeviceCredential()) },
        body: JSON.stringify({ action: 'plugin-viewer-heartbeat', pluginInstanceId, viewerInstanceId }),
      },
      8_000,
    );
  } catch {
    /* heartbeat failures are non-blocking */
  } finally {
    pluginViewerHeartbeatInFlight = false;
  }
}
