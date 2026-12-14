import { db } from "./db.ts";

export interface Settings {
  globalStorageBytes: number;   // 0 = unlimited (total across all users)
  defaultUserQuotaBytes: number; // 0 = unlimited
  maxFileBytes: number;          // 0 = unlimited
  autoProvision: boolean;        // create accounts on first SSO login
  allowedEmailDomains: string[]; // empty = any domain the identity provider allows
  allowLinks: boolean;           // users may create public share links
  maxLinkDays: number;           // 0 = links may never expire
  sessionIdleMinutes: number;    // sign out after this long without activity
  sessionMaxHours: number;       // sign out after this long regardless
}

const DEFAULTS: Settings = {
  globalStorageBytes: 0,
  defaultUserQuotaBytes: 10 * 1024 ** 3,
  maxFileBytes: 5 * 1024 ** 3,
  autoProvision: true,
  allowedEmailDomains: [],
  allowLinks: true,
  maxLinkDays: 30,
  sessionIdleMinutes: 120,
  sessionMaxHours: 168,
};

export function getSettings(): Settings {
  const rows = db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
  const s: any = { ...DEFAULTS };
  for (const r of rows) if (r.key in DEFAULTS) s[r.key] = JSON.parse(r.value);
  return s;
}

export function updateSettings(patch: Partial<Settings>) {
  const stmt = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  db.transaction(() => {
    for (const [k, v] of Object.entries(patch)) if (k in DEFAULTS) stmt.run(k, JSON.stringify(v));
  })();
}

export function effectiveQuota(userQuota: number | null): number {
  return userQuota ?? getSettings().defaultUserQuotaBytes;
}

export function totalUsed(): number {
  return (db.prepare("SELECT COALESCE(SUM(used_bytes),0) AS t FROM users").get() as { t: number }).t;
}

/** Reserve space for an upload. Throws with a user-facing message if a limit would be exceeded. */
export function reserveSpace(userId: string, bytes: number) {
  db.transaction(() => {
    const s = getSettings();
    if (s.maxFileBytes > 0 && bytes > s.maxFileBytes) throw new LimitError("File is larger than the maximum file size allowed on this server.");
    const u = db.prepare("SELECT used_bytes, quota_bytes FROM users WHERE id = ?").get(userId) as { used_bytes: number; quota_bytes: number | null };
    const quota = effectiveQuota(u.quota_bytes);
    if (quota > 0 && u.used_bytes + bytes > quota) throw new LimitError("Not enough space left in your storage quota.");
    if (s.globalStorageBytes > 0 && totalUsed() + bytes > s.globalStorageBytes) throw new LimitError("The server's total storage limit has been reached.");
    db.prepare("UPDATE users SET used_bytes = used_bytes + ? WHERE id = ?").run(bytes, userId);
  }).immediate();
}

/** Moves storage use from one user to another (an item moved into someone else's folder). Call inside a transaction. */
export function transferSpace(fromId: string, toId: string, bytes: number) {
  const u = db.prepare("SELECT used_bytes, quota_bytes FROM users WHERE id = ?").get(toId) as { used_bytes: number; quota_bytes: number | null };
  const quota = effectiveQuota(u.quota_bytes);
  if (quota > 0 && u.used_bytes + bytes > quota) throw new LimitError("There isn't enough space left in the destination owner's storage.");
  db.prepare("UPDATE users SET used_bytes = used_bytes + ? WHERE id = ?").run(bytes, toId);
  releaseSpace(fromId, bytes);
}

export function releaseSpace(userId: string, bytes: number) {
  db.prepare("UPDATE users SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?").run(bytes, userId);
}

export class LimitError extends Error {
  statusCode = 413;
}
