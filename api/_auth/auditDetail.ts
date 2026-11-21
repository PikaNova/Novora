const summaryNumbers = new Set(['updatedAt', 'updated_at', 'count', 'added', 'removed', 'updated', 'items', 'ruleCount']);
const summaryBooleans = new Set(['replaced', 'created', 'oldEnabled', 'newEnabled']);
const summaryStrings = new Set(['majorName', 'className', 'gradeName', 'subject', 'title', 'oldName', 'newName']);
const commandStrings = new Set(['commandId', 'commandAction', 'status']);

export function publicAuditDetail(action: string, detail: unknown): Record<string, string | number | boolean> | null {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const result: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (action.startsWith('device.command.')) {
      if (commandStrings.has(key) && typeof value === 'string' && value.length <= 128) result[key] = value;
      if (key === 'minutes' && typeof value === 'number' && Number.isFinite(value)) result[key] = value;
    } else if (summaryNumbers.has(key) && typeof value === 'number' && Number.isFinite(value)) result[key] = value;
    else if (summaryBooleans.has(key) && typeof value === 'boolean') result[key] = value;
    else if (summaryStrings.has(key) && typeof value === 'string' && value.length <= 120) result[key] = value;
  }
  return Object.keys(result).length ? result : null;
}
