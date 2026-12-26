export const DEFAULT_PAIRING_MINUTES = 10;
export const MIN_PAIRING_MINUTES = 1;
export const MAX_PAIRING_MINUTES = 1440;
export const MAX_PAIRING_BATCH = 100;

export type DevicePairingSettings = {
  enabled: boolean;
  expiresInMinutes: number;
  allowDeviceReplacement: boolean;
  allowDirectBindingReplacement: boolean;
};
export type DevicePairingCodeInfo = {
  id: string;
  gradeId: string;
  classId: string;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
  status: 'pending' | 'used' | 'expired' | 'disabled' | 'bound';
  code?: string;
  disabled?: boolean;
};

export function readPairingSettings(metadata: unknown): DevicePairingSettings {
  const source = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : {};
  const minutes = source.devicePairingCodeMinutes;
  return {
    enabled: source.devicePairingCodesEnabled === true,
    allowDeviceReplacement: source.devicePairingAllowReplacement === true,
    allowDirectBindingReplacement: source.deviceBindingAllowReplacement === true,
    expiresInMinutes:
      typeof minutes === 'number' &&
      Number.isInteger(minutes) &&
      minutes >= MIN_PAIRING_MINUTES &&
      minutes <= MAX_PAIRING_MINUTES
        ? minutes
        : DEFAULT_PAIRING_MINUTES,
  };
}
