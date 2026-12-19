/**
 * Per-device hardware preferences (scanner suffix/mode, camera, label
 * template). Stored in localStorage of this device only: never secrets, never
 * business data.
 */
export interface DeviceProfile {
  version: 1;
  scanner: { mode: "field" | "global"; suffix: "Enter" | "Tab"; interKeyMs: number; groupSeparatorKey?: string };
  camera: { deviceId?: string; decoder: "auto" | "native" | "zxing" };
  labels: { templateId: string; sheet?: { columns: number; rows: number } };
  updatedAt: string;
}

export const DEFAULT_DEVICE_PROFILE: DeviceProfile = {
  version: 1,
  scanner: { mode: "field", suffix: "Enter", interKeyMs: 50 },
  camera: { decoder: "auto" },
  labels: { templateId: "thermal50x30" },
  updatedAt: new Date(0).toISOString(),
};

interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

export function loadDeviceProfile(appId: string, storage?: KV): DeviceProfile {
  const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  try {
    const raw = s?.getItem(`n4a:cp:device:${appId}`);
    if (!raw) return DEFAULT_DEVICE_PROFILE;
    const p = JSON.parse(raw) as Partial<DeviceProfile>;
    if (p.version !== 1) return DEFAULT_DEVICE_PROFILE;
    return { ...DEFAULT_DEVICE_PROFILE, ...p, scanner: { ...DEFAULT_DEVICE_PROFILE.scanner, ...p.scanner }, camera: { ...DEFAULT_DEVICE_PROFILE.camera, ...p.camera }, labels: { ...DEFAULT_DEVICE_PROFILE.labels, ...p.labels } };
  } catch {
    return DEFAULT_DEVICE_PROFILE;
  }
}

export function saveDeviceProfile(appId: string, p: Omit<DeviceProfile, "version" | "updatedAt">, storage?: KV): DeviceProfile {
  const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  const full: DeviceProfile = { ...p, version: 1, updatedAt: new Date().toISOString() };
  s?.setItem(`n4a:cp:device:${appId}`, JSON.stringify(full));
  return full;
}
