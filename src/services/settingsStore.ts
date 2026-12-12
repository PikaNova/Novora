/* Browser persistence for app settings and the local-first conflict journal. */
export const APP_SETTINGS_KEY = 'AppSettings';
export const APP_SETTINGS_CHANGED_EVENT = 'exam-board:settings-changed';

const DB = 'exam-board-offline';
const VERSION = 1;
type RecordValue = { key: string; value: unknown; updatedAt: number };

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('records')) db.createObjectStore('records', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function put(key: string, value: unknown): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('records', 'readwrite');
    tx.objectStore('records').put({ key, value, updatedAt: Date.now() } satisfies RecordValue);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export function readAppSettingsRaw(): string | null {
  if (typeof localStorage === 'undefined') return null;
  return localStorage.getItem(APP_SETTINGS_KEY);
}

export function writeAppSettingsRaw(value: string): void {
  localStorage.setItem(APP_SETTINGS_KEY, value);
}

export function notifyAppSettingsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(APP_SETTINGS_CHANGED_EVENT));
}

export async function mirrorAppSettings(value: unknown): Promise<void> {
  try {
    await put('app-settings-v1', value);
  } catch {
    /* localStorage remains fallback */
  }
}

export async function recordSyncConflict(conflictCount: number, local: unknown, remote: unknown): Promise<void> {
  try {
    await put(`conflict-${Date.now()}`, { conflictCount, local, remote });
  } catch {
    /* conflict remains in pending outbox */
  }
}
