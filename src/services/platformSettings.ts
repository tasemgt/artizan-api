// src/services/platformSettings.ts
// Values a super admin can change from the dashboard (Platform Settings)
// without a redeploy. Stored in platform_settings; a key with no row falls
// back to its env var, then to its default. Kept in memory so callers read
// them synchronously: loaded on startup, re-read every minute (covers more
// than one server instance) and updated immediately on an admin change.

import { prisma } from '../server';

export const SETTING_DEFS = {
  // The artisan's flat per-request fee (see services/artisanFee.ts).
  artisanRequestFeeNgn: { env: 'ARTISAN_REQUEST_FEE_NGN', default: 500, min: 0, max: 100000 },
  // How far /artisans/nearby looks for artisans.
  farArtisanRadiusKm:   { env: 'FAR_ARTISAN_RADIUS_KM',   default: 10,  min: 1, max: 100 },
} as const;

export type SettingKey = keyof typeof SETTING_DEFS;

export interface SettingInfo {
  key: SettingKey;
  value: number;
  source: 'dashboard' | 'env' | 'default';
  updatedAt: string | null;
}

const fromDb = new Map<SettingKey, { value: number; updatedAt: Date }>();

function envOrDefault(key: SettingKey): { value: number; source: 'env' | 'default' } {
  const def = SETTING_DEFS[key];
  const parsed = parseFloat(process.env[def.env] ?? '');
  return Number.isFinite(parsed) && parsed >= def.min && parsed <= def.max
    ? { value: parsed, source: 'env' }
    : { value: def.default, source: 'default' };
}

export function getSetting(key: SettingKey): number {
  return fromDb.get(key)?.value ?? envOrDefault(key).value;
}

export function listSettings(): SettingInfo[] {
  return (Object.keys(SETTING_DEFS) as SettingKey[]).map((key) => {
    const row = fromDb.get(key);
    if (row) return { key, value: row.value, source: 'dashboard', updatedAt: row.updatedAt.toISOString() };
    const fallback = envOrDefault(key);
    return { key, value: fallback.value, source: fallback.source, updatedAt: null };
  });
}

export async function loadPlatformSettings(): Promise<void> {
  const rows = await prisma.platformSetting.findMany();
  fromDb.clear();
  for (const row of rows) {
    if (!(row.key in SETTING_DEFS)) continue;
    const value = Number(row.value);
    if (Number.isFinite(value)) fromDb.set(row.key as SettingKey, { value, updatedAt: row.updatedAt });
  }
}

export async function saveSettings(values: Partial<Record<SettingKey, number>>, adminId: string): Promise<void> {
  const entries = Object.entries(values) as [SettingKey, number][];
  await prisma.$transaction(entries.map(([key, value]) => prisma.platformSetting.upsert({
    where: { key },
    create: { key, value, updatedById: adminId },
    update: { value, updatedById: adminId },
  })));
  await loadPlatformSettings();
}

export function startPlatformSettingsRefresh(log: (e: unknown) => void): void {
  loadPlatformSettings().catch(log);
  setInterval(() => { loadPlatformSettings().catch(log); }, 60_000).unref();
}
