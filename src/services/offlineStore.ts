// Compatibility boundary for existing sync callers. New settings code imports
// the persistence implementation from settingsStore directly.
export { mirrorAppSettings, recordSyncConflict } from './settingsStore.js';
