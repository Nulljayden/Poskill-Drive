// Admin panel API. Admins manage accounts and limits only. There is deliberately no endpoint
// that returns file names, file contents, keys, or lets an admin act as another user.
import type { FastifyInstance } from "fastify";
import { audit, db } from "./db.ts";
import { requireAdmin } from "./auth.ts";
import { httpError, UUID_RE } from "./access.ts";
import { getSettings, totalUsed, updateSettings, type Settings } from "./settings.ts";
import { deleteTree } from "./routes-drive.ts";

export function adminRoutes(app: FastifyInstance) {
  app.get("/api/admin/overview", { preHandler: requireAdmin }, async () => {
    const users = (db.prepare("SELECT COUNT(*) AS c FROM users").get() as any).c;
    const files = (db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE type = 'file'").get() as any).c;
    return { settings: getSettings(), totalUsedBytes: totalUsed(), userCount: users, fileCount: files };
  });

  app.put("/api/admin/settings", { preHandler: requireAdmin }, async (req) => {
    applySettings(req.body as Partial<Settings>, req.user!.id, req.ip);
    return getSettings();
  });

  app.get("/api/admin/users", { preHandler: requireAdmin }, async () => {
    const rows = db.prepare(`
      SELECT u.id, u.email, u.name, u.is_admin, u.disabled, u.quota_bytes, u.used_bytes, u.created_at, u.last_login_at,
             (SELECT COUNT(*) FROM nodes n WHERE n.owner_id = u.id AND n.type = 'file') AS file_count,
             EXISTS (SELECT 1 FROM user_keys k WHERE k.user_id = u.id) AS has_keys
      FROM users u ORDER BY u.email`).all() as any[];
    return rows.map((r) => ({
      id: r.id, email: r.email, name: r.name, isAdmin: !!r.is_admin, disabled: !!r.disabled, quotaBytes: r.quota_bytes,
      usedBytes: r.used_bytes, createdAt: r.created_at, lastLoginAt: r.last_login_at, fileCount: r.file_count, hasKeys: !!r.has_keys,
    }));
  });

  app.patch("/api/admin/users/:id", { preHandler: requireAdmin }, async (req) => {
    const id = String((req.params as any).id);
    if (!UUID_RE.test(id) || !db.prepare("SELECT 1 FROM users WHERE id = ?").get(id)) throw httpError(404, "User not found");
    const b = req.body as any;
    if (b.quotaBytes !== undefined) {
      if (b.quotaBytes !== null && !(Number.isSafeInteger(b.quotaBytes) && b.quotaBytes >= 0)) throw httpError(400, "Invalid quota");
      db.prepare("UPDATE users SET quota_bytes = ? WHERE id = ?").run(b.quotaBytes, id);
    }
    if (b.disabled !== undefined) {
      if (id === req.user!.id) throw httpError(400, "You cannot disable yourself");
      db.prepare("UPDATE users SET disabled = ? WHERE id = ?").run(b.disabled ? 1 : 0, id);
      if (b.disabled) db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    }
    if (b.isAdmin !== undefined) {
      if (id === req.user!.id) throw httpError(400, "You cannot change your own admin role");
      db.prepare("UPDATE users SET is_admin = ? WHERE id = ?").run(b.isAdmin ? 1 : 0, id);
    }
    audit(req.user!.id, "admin.user_changed", `${id} ${JSON.stringify(b)}`, req.ip);
    return { ok: true };
  });

  // Deletes the account and all of its (encrypted) data. Nobody can read that data, so this is the
  // only thing an admin can do with it.
  app.delete("/api/admin/users/:id", { preHandler: requireAdmin }, async (req) => {
    const id = String((req.params as any).id);
    if (id === req.user!.id) throw httpError(400, "You cannot delete yourself");
    const u = db.prepare("SELECT email FROM users WHERE id = ?").get(id) as { email: string } | undefined;
    if (!u) throw httpError(404, "User not found");
    const tops = db.prepare("SELECT id FROM nodes WHERE owner_id = ? AND parent_id IS NULL").all(id) as { id: string }[];
    for (const t of tops) await deleteTree(t.id);
    db.prepare("DELETE FROM users WHERE id = ?").run(id);
    audit(req.user!.id, "admin.user_deleted", u.email, req.ip);
    return { ok: true };
  });

  app.get("/api/admin/audit", { preHandler: requireAdmin }, async () => {
    return db.prepare(`SELECT a.at, a.action, a.detail, a.ip, u.email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 300`).all();
  });
}

/** Validates and saves limit/access settings (used by the Admin page and by first-run setup). */
export function applySettings(b: Partial<Settings>, userId: string, ip: string) {
  const patch: Partial<Settings> = {};
  const nonNeg = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
  for (const k of ["globalStorageBytes", "defaultUserQuotaBytes", "maxFileBytes", "maxLinkDays"] as const) {
    if (b[k] !== undefined) {
      if (!nonNeg(b[k])) throw httpError(400, `Invalid ${k}`);
      patch[k] = b[k] as number;
    }
  }
  for (const k of ["sessionIdleMinutes", "sessionMaxHours"] as const) {
    if (b[k] !== undefined) {
      if (!Number.isSafeInteger(b[k]) || (b[k] as number) < 5 || (b[k] as number) > 100000) throw httpError(400, `Invalid ${k}`);
      patch[k] = b[k] as number;
    }
  }
  for (const k of ["autoProvision", "allowLinks"] as const) if (b[k] !== undefined) patch[k] = !!b[k];
  if (b.allowedEmailDomains !== undefined) {
    if (!Array.isArray(b.allowedEmailDomains)) throw httpError(400, "Invalid domains");
    patch.allowedEmailDomains = b.allowedEmailDomains.map((d) => String(d).trim().toLowerCase()).filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d));
  }
  updateSettings(patch);
  audit(userId, "admin.settings_changed", JSON.stringify(patch), ip);
}
