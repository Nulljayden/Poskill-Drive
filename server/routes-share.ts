import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { audit, db, now } from "./db.ts";
import { requireUser } from "./auth.ts";
import { cleanPerms, getNode, httpError, isWithin, P_ADMIN, publicNode, str, userAccess, type NodeRow } from "./access.ts";
import { directoryEnabled, groupMembers, searchDirectory, type DirGroup } from "./directory.ts";
import { getSettings } from "./settings.ts";
import { getChunk } from "./storage.ts";

const LINK_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

/** The user must own the item, or have "admin" (manage sharing) permission on it. */
function manageAccess(userId: string, nodeId: string) {
  const acc = userAccess(userId, nodeId);
  if (!acc) throw httpError(404, "Not found");
  if (!(acc.perms & P_ADMIN)) throw httpError(403, "You don't have permission to manage sharing for this item.");
  return acc;
}

/** Brings a group share in line with the group's current members in the SSO directory. */
async function syncGroupShare(gsId: string) {
  const gs = db.prepare("SELECT g.*, u.email AS owner_email FROM group_shares g JOIN users u ON u.id = g.owner_id WHERE g.id = ?").get(gsId) as any;
  if (!gs) return;
  const members = (await groupMembers(gs.group_ref)).filter((m) => m.email !== gs.owner_email);
  const want = new Map(members.map((m) => [m.email, m]));
  db.transaction(() => {
    const have = db.prepare("SELECT id, recipient_email FROM shares WHERE group_share_id = ?").all(gsId) as { id: string; recipient_email: string }[];
    for (const h of have) if (!want.has(h.recipient_email)) db.prepare("DELETE FROM shares WHERE id = ?").run(h.id);
    const haveSet = new Set(have.map((h) => h.recipient_email));
    for (const m of members) {
      if (haveSet.has(m.email)) continue;
      const u = db.prepare("SELECT id FROM users WHERE email = ?").get(m.email) as { id: string } | undefined;
      db.prepare("INSERT INTO shares (id, node_id, owner_id, recipient_id, recipient_email, recipient_name, wrapped_key, perms, group_share_id, created_by, created_at) VALUES (?,?,?,?,?,?,NULL,?,?,?,?)")
        .run(randomUUID(), gs.node_id, gs.owner_id, u?.id ?? null, m.email, m.name, gs.perms, gsId, gs.created_by, now());
    }
    db.prepare("UPDATE group_shares SET synced_at = ? WHERE id = ?").run(now(), gsId);
  })();
}

/** Re-checks group membership (at most every 10 minutes per group) for groups this user can manage. */
async function syncGroupsFor(userId: string) {
  const rows = db.prepare("SELECT id, node_id, owner_id FROM group_shares WHERE synced_at < ?").all(now() - 10 * 60_000) as any[];
  for (const r of rows) {
    if (r.owner_id !== userId && !((userAccess(userId, r.node_id)?.perms ?? 0) & P_ADMIN)) continue;
    try { await syncGroupShare(r.id); } catch { /* directory unavailable; try again later */ }
  }
}

function shareStatus(r: { wrapped_key: string | null; recipient_id: string | null; has_keys: number }) {
  if (r.wrapped_key) return "active";
  if (!r.recipient_id || !r.has_keys) return "waiting-signin"; // they need to sign in and set a passphrase
  return "waiting-key"; // finished automatically next time someone with access opens the drive
}

export function shareRoutes(app: FastifyInstance) {
  // ---------- finding people and groups ----------
  app.get("/api/directory/search", { preHandler: requireUser, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const q = String((req.query as any).q ?? "").trim().slice(0, 100);
    if (q.length < 2) return { users: [], groups: [], directory: directoryEnabled() };
    const like = `%${q.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
    const local = db.prepare(`SELECT u.id, u.email, u.name, k.public_key FROM users u LEFT JOIN user_keys k ON k.user_id = u.id
      WHERE u.disabled = 0 AND u.id != ? AND (u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\') ORDER BY u.name LIMIT 20`).all(req.user!.id, like, like) as any[];
    const byEmail = new Map<string, any>();
    for (const u of local) byEmail.set(u.email, { email: u.email, name: u.name, userId: u.id, publicKey: u.public_key ?? null });
    let groups: DirGroup[] = [];
    let warning: string | undefined;
    try {
      const d = await searchDirectory(q);
      groups = d.groups;
      for (const du of d.users) {
        if (du.email === req.user!.email || byEmail.has(du.email)) continue;
        const u = db.prepare("SELECT u.id, k.public_key FROM users u LEFT JOIN user_keys k ON k.user_id = u.id WHERE u.email = ? AND u.disabled = 0").get(du.email) as any;
        byEmail.set(du.email, { email: du.email, name: du.name, userId: u?.id ?? null, publicKey: u?.public_key ?? null });
      }
    } catch (e: any) {
      warning = e.message;
    }
    return { users: [...byEmail.values()].slice(0, 25), groups, directory: directoryEnabled(), warning };
  });

  // ---------- sharing with a person ----------
  app.post("/api/shares", { preHandler: requireUser }, async (req, reply) => {
    const b = req.body as any;
    const acc = manageAccess(req.user!.id, String(b.nodeId));
    const email = String(b.email ?? "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw httpError(400, "Invalid email address");
    const ownerEmail = (db.prepare("SELECT email FROM users WHERE id = ?").get(acc.node.owner_id) as any).email;
    if (email === ownerEmail || email === req.user!.email) throw httpError(400, "That person already has access.");
    const perms = cleanPerms(b.perms) & acc.perms; // can't give more than you have
    const u = db.prepare("SELECT u.id, u.name, k.public_key FROM users u LEFT JOIN user_keys k ON k.user_id = u.id WHERE u.email = ? AND u.disabled = 0").get(email) as any;
    const wrapped = b.wrappedKey ? str(b.wrappedKey, 2048) : null;
    if (u?.public_key && !wrapped) throw httpError(400, "Missing encrypted key for this person.");
    const name = String(b.name || u?.name || email).slice(0, 200);
    const existing = db.prepare("SELECT id FROM shares WHERE node_id = ? AND recipient_email = ? AND group_share_id IS NULL").get(acc.node.id, email) as any;
    if (existing) {
      db.prepare("UPDATE shares SET perms = ?, wrapped_key = COALESCE(?, wrapped_key), recipient_id = COALESCE(?, recipient_id), dismissed = 0 WHERE id = ?").run(perms, wrapped, u?.id ?? null, existing.id);
    } else {
      db.prepare("INSERT INTO shares (id, node_id, owner_id, recipient_id, recipient_email, recipient_name, wrapped_key, perms, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(randomUUID(), acc.node.id, acc.node.owner_id, u?.id ?? null, email, name, wrapped, perms, req.user!.id, now());
    }
    audit(req.user!.id, "share.created", `to ${email} perms ${perms}`, req.ip);
    return reply.code(201).send({ ok: true });
  });

  app.patch("/api/shares/:id", { preHandler: requireUser }, async (req) => {
    const sh = db.prepare("SELECT node_id, group_share_id FROM shares WHERE id = ?").get(String((req.params as any).id)) as any;
    if (!sh) throw httpError(404, "Not found");
    if (sh.group_share_id) throw httpError(400, "Change the group's permissions instead.");
    const acc = manageAccess(req.user!.id, sh.node_id);
    const perms = cleanPerms((req.body as any).perms) & acc.perms;
    db.prepare("UPDATE shares SET perms = ? WHERE id = ?").run(perms, String((req.params as any).id));
    audit(req.user!.id, "share.changed", `perms ${perms}`, req.ip);
    return { ok: true };
  });

  // The recipient removes it from their list, or someone who manages the item revokes it.
  app.delete("/api/shares/:id", { preHandler: requireUser }, async (req) => {
    const id = String((req.params as any).id);
    const sh = db.prepare("SELECT node_id, recipient_id, group_share_id FROM shares WHERE id = ?").get(id) as any;
    if (!sh) throw httpError(404, "Not found");
    if (sh.recipient_id === req.user!.id) {
      // For a group share, hide it (otherwise the next group sync would add it back).
      if (sh.group_share_id) db.prepare("UPDATE shares SET dismissed = 1, wrapped_key = NULL WHERE id = ?").run(id);
      else db.prepare("DELETE FROM shares WHERE id = ?").run(id);
    } else {
      manageAccess(req.user!.id, sh.node_id);
      if (sh.group_share_id) throw httpError(400, "This person has access through a group. Remove the group instead.");
      db.prepare("DELETE FROM shares WHERE id = ?").run(id);
    }
    audit(req.user!.id, "share.removed", "", req.ip);
    return { ok: true };
  });

  // ---------- sharing with a group ----------
  app.post("/api/group-shares", { preHandler: requireUser }, async (req, reply) => {
    const b = req.body as any;
    const acc = manageAccess(req.user!.id, String(b.nodeId));
    if (!directoryEnabled()) throw httpError(400, "Connect an SSO directory in Admin to share with groups.");
    const groupRef = String(b.groupId ?? "").slice(0, 200);
    if (!groupRef) throw httpError(400, "Missing group");
    const perms = cleanPerms(b.perms) & acc.perms;
    const existing = db.prepare("SELECT id FROM group_shares WHERE node_id = ? AND group_ref = ?").get(acc.node.id, groupRef) as any;
    const id = existing?.id ?? randomUUID();
    if (existing) {
      db.prepare("UPDATE group_shares SET perms = ? WHERE id = ?").run(perms, id);
      db.prepare("UPDATE shares SET perms = ? WHERE group_share_id = ?").run(perms, id);
    } else {
      db.prepare("INSERT INTO group_shares (id, node_id, owner_id, group_ref, group_name, perms, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(id, acc.node.id, acc.node.owner_id, groupRef, String(b.groupName ?? groupRef).slice(0, 200), perms, req.user!.id, now());
    }
    await syncGroupShare(id);
    audit(req.user!.id, "share.group_created", `group ${b.groupName ?? groupRef} perms ${perms}`, req.ip);
    return reply.code(201).send({ id });
  });

  app.patch("/api/group-shares/:id", { preHandler: requireUser }, async (req) => {
    const gs = db.prepare("SELECT node_id FROM group_shares WHERE id = ?").get(String((req.params as any).id)) as any;
    if (!gs) throw httpError(404, "Not found");
    const acc = manageAccess(req.user!.id, gs.node_id);
    const perms = cleanPerms((req.body as any).perms) & acc.perms;
    db.prepare("UPDATE group_shares SET perms = ? WHERE id = ?").run(perms, String((req.params as any).id));
    db.prepare("UPDATE shares SET perms = ? WHERE group_share_id = ?").run(perms, String((req.params as any).id));
    return { ok: true };
  });

  app.delete("/api/group-shares/:id", { preHandler: requireUser }, async (req) => {
    const gs = db.prepare("SELECT node_id FROM group_shares WHERE id = ?").get(String((req.params as any).id)) as any;
    if (!gs) throw httpError(404, "Not found");
    manageAccess(req.user!.id, gs.node_id);
    db.prepare("DELETE FROM group_shares WHERE id = ?").run(String((req.params as any).id)); // member shares cascade
    audit(req.user!.id, "share.group_removed", "", req.ip);
    return { ok: true };
  });

  // ---------- what's shared, and with whom ----------
  app.get("/api/nodes/:id/sharing", { preHandler: requireUser }, async (req) => {
    const acc = manageAccess(req.user!.id, (req.params as any).id);
    const people = db.prepare(`SELECT s.id, s.recipient_email, s.recipient_name, s.perms, s.wrapped_key, s.recipient_id,
        EXISTS (SELECT 1 FROM user_keys k WHERE k.user_id = s.recipient_id) AS has_keys
      FROM shares s WHERE s.node_id = ? AND s.group_share_id IS NULL ORDER BY s.created_at`).all(acc.node.id) as any[];
    const groups = db.prepare(`SELECT g.id, g.group_name, g.perms,
        (SELECT COUNT(*) FROM shares s WHERE s.group_share_id = g.id) AS members,
        (SELECT COUNT(*) FROM shares s WHERE s.group_share_id = g.id AND s.wrapped_key IS NOT NULL) AS active
      FROM group_shares g WHERE g.node_id = ? ORDER BY g.created_at`).all(acc.node.id) as any[];
    const links = db.prepare("SELECT id, pw_salt, expires_at, max_downloads, download_count, created_at FROM links WHERE node_id = ? ORDER BY created_at").all(acc.node.id) as any[];
    const owner = db.prepare("SELECT email, name FROM users WHERE id = ?").get(acc.node.owner_id) as any;
    return {
      myPerms: acc.perms,
      owner: { email: owner.email, name: owner.name },
      people: people.map((p) => ({ id: p.id, email: p.recipient_email, name: p.recipient_name, perms: p.perms, status: shareStatus(p) })),
      groups: groups.map((g) => ({ id: g.id, name: g.group_name, perms: g.perms, members: g.members, active: g.active })),
      links: links.map((l) => ({ id: l.id, hasPassword: !!l.pw_salt, expiresAt: l.expires_at, maxDownloads: l.max_downloads, downloadCount: l.download_count, createdAt: l.created_at })),
    };
  });

  app.get("/api/shares/incoming", { preHandler: requireUser }, async (req) => {
    const rows = db.prepare(`
      SELECT s.id AS share_id, s.wrapped_key AS share_key, s.perms, s.created_at AS shared_at, u.email AS owner_email, u.name AS owner_name, n.*
      FROM shares s JOIN nodes n ON n.id = s.node_id JOIN users u ON u.id = s.owner_id
      WHERE s.recipient_id = ? AND s.dismissed = 0 AND n.status = 'ready' AND u.disabled = 0 ORDER BY s.created_at DESC`).all(req.user!.id) as any[];
    // One entry per item: a person may have it both directly and through a group.
    const byNode = new Map<string, any>();
    for (const r of rows) {
      const cur = byNode.get(r.id);
      if (!cur) byNode.set(r.id, { ...r, perms: r.share_key ? r.perms : 0 });
      else {
        cur.perms |= r.share_key ? r.perms : 0;
        if (!cur.share_key && r.share_key) Object.assign(cur, { share_id: r.share_id, share_key: r.share_key });
      }
    }
    const items = [], waiting = [];
    for (const r of byNode.values()) {
      if (r.share_key) items.push({ shareId: r.share_id, shareKey: r.share_key, perms: r.perms, sharedAt: r.shared_at, ownerEmail: r.owner_email, ownerName: r.owner_name, node: publicNode(r as NodeRow) });
      else waiting.push({ shareId: r.share_id, ownerEmail: r.owner_email, ownerName: r.owner_name, sharedAt: r.shared_at });
    }
    return { items, waiting };
  });

  // Shares that still need their key encrypted to the recipient. The browser of anyone who can
  // manage the item does this automatically, because the server can't (it never has the keys).
  app.get("/api/shares/to-complete", { preHandler: requireUser }, async (req) => {
    if (directoryEnabled()) await syncGroupsFor(req.user!.id);
    const rows = db.prepare(`SELECT s.id, s.node_id, s.owner_id, s.recipient_id, s.recipient_email, k.public_key
      FROM shares s JOIN user_keys k ON k.user_id = s.recipient_id JOIN users u ON u.id = s.recipient_id
      WHERE s.wrapped_key IS NULL AND s.dismissed = 0 AND u.disabled = 0`).all() as any[];
    const out = [];
    for (const r of rows) {
      if (r.owner_id !== req.user!.id && !((userAccess(req.user!.id, r.node_id)?.perms ?? 0) & P_ADMIN)) continue;
      if (out.length >= 200) break;
      out.push({ shareId: r.id, nodeId: r.node_id, recipientId: r.recipient_id, email: r.recipient_email, publicKey: r.public_key });
    }
    return { items: out };
  });

  app.post("/api/shares/:id/complete", { preHandler: requireUser }, async (req) => {
    const sh = db.prepare("SELECT node_id FROM shares WHERE id = ?").get(String((req.params as any).id)) as any;
    if (!sh) throw httpError(404, "Not found");
    manageAccess(req.user!.id, sh.node_id);
    db.prepare("UPDATE shares SET wrapped_key = ? WHERE id = ? AND wrapped_key IS NULL").run(str((req.body as any).wrappedKey, 2048), String((req.params as any).id));
    return { ok: true };
  });

  // ---------- share links ----------
  // The decryption key lives only in the link's #fragment, which browsers never send to the server.
  app.post("/api/links", { preHandler: requireUser }, async (req, reply) => {
    const s = getSettings();
    if (!s.allowLinks) throw httpError(403, "Share links are disabled on this server.");
    const b = req.body as any;
    const acc = manageAccess(req.user!.id, String(b.nodeId));
    const node = acc.node;
    const id = str(b.id, 22, LINK_ID_RE);
    let expiresAt: number | null = b.expiresAt == null ? null : Number(b.expiresAt);
    if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= now())) throw httpError(400, "Invalid expiry");
    if (s.maxLinkDays > 0) {
      const limit = now() + s.maxLinkDays * 86400_000;
      if (expiresAt === null || expiresAt > limit) throw httpError(400, `Links must expire within ${s.maxLinkDays} days on this server.`);
    }
    const maxDl = b.maxDownloads == null ? null : Number(b.maxDownloads);
    if (maxDl !== null && (!Number.isSafeInteger(maxDl) || maxDl < 1)) throw httpError(400, "Invalid download limit");
    const pwSalt = b.pwSalt ? str(b.pwSalt, 64) : null;
    db.prepare("INSERT INTO links (id, node_id, owner_id, wrapped_key, auth_hash, pw_salt, expires_at, max_downloads, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      id, node.id, node.owner_id, str(b.wrappedKey, 2048), str(b.authHash, 64, HEX64), pwSalt, expiresAt, maxDl, now(), req.user!.id,
    );
    audit(req.user!.id, "link.created", pwSalt ? "password" : "", req.ip);
    return reply.code(201).send({ id });
  });

  app.delete("/api/links/:id", { preHandler: requireUser }, async (req) => {
    const l = db.prepare("SELECT node_id FROM links WHERE id = ?").get(String((req.params as any).id)) as any;
    if (!l) throw httpError(404, "Not found");
    manageAccess(req.user!.id, l.node_id);
    db.prepare("DELETE FROM links WHERE id = ?").run(String((req.params as any).id));
    audit(req.user!.id, "link.removed", "", req.ip);
    return { ok: true };
  });

  // ---------- public access through a link ----------
  const pub = { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } };

  app.get("/api/public/links/:id", pub, async (req) => {
    const l = liveLink(String((req.params as any).id));
    return { pwSalt: l.pw_salt };
  });

  app.get("/api/public/links/:id/root", pub, async (req) => {
    const l = authedLink(req);
    const node = getNode(l.node_id)!;
    // Don't reveal where the item sits in the owner's drive.
    return { linkKey: l.wrapped_key, node: { ...publicNode(node), parentId: null, wrappedKey: "" } };
  });

  app.get("/api/public/links/:id/nodes", pub, async (req) => {
    const l = authedLink(req);
    const parent = getNode(String((req.query as any).parent ?? ""));
    if (!parent || parent.type !== "folder" || !isWithin(parent.id, l.node_id)) throw httpError(404, "Not found");
    const rows = db.prepare("SELECT * FROM nodes WHERE parent_id = ? AND status = 'ready'").all(parent.id) as NodeRow[];
    return { items: rows.map(publicNode) };
  });

  app.get("/api/public/links/:id/files/:nodeId/chunks/:n", { config: { rateLimit: { max: 3000, timeWindow: "1 minute" } } }, async (req, reply) => {
    const l = authedLink(req, false); // the limit is checked when a download starts (chunk 0)
    const { nodeId, n } = req.params as any;
    const node = getNode(nodeId);
    const idx = Number(n);
    if (!node || node.type !== "file" || node.status !== "ready" || !isWithin(node.id, l.node_id)) throw httpError(404, "Not found");
    if (!Number.isInteger(idx) || idx < 0 || idx >= node.chunk_count) throw httpError(400, "Bad chunk index");
    if (idx === 0) {
      const r = db.prepare("UPDATE links SET download_count = download_count + 1 WHERE id = ? AND (max_downloads IS NULL OR download_count < max_downloads)").run(l.id);
      if (!r.changes) throw httpError(410, "This link has reached its download limit.");
    }
    reply.header("Content-Type", "application/octet-stream").header("Cache-Control", "no-store");
    return reply.send(await getChunk(node.id, idx, node.blob_rev));
  });
}

interface LinkRow { id: string; node_id: string; wrapped_key: string; auth_hash: string; pw_salt: string | null; expires_at: number | null; max_downloads: number | null; download_count: number }

function liveLink(id: string, checkLimit = true): LinkRow {
  if (!LINK_ID_RE.test(id)) throw httpError(404, "Link not found");
  const l = db.prepare("SELECT l.* FROM links l JOIN users u ON u.id = l.owner_id WHERE l.id = ? AND u.disabled = 0").get(id) as LinkRow | undefined;
  if (!l) throw httpError(404, "Link not found");
  if (l.expires_at !== null && l.expires_at < now()) throw httpError(410, "This link has expired.");
  if (checkLimit && l.max_downloads !== null && l.download_count >= l.max_downloads) throw httpError(410, "This link has reached its download limit.");
  return l;
}

function authedLink(req: FastifyRequest, checkLimit = true): LinkRow {
  const l = liveLink(String((req.params as any).id), checkLimit);
  const proof = String(req.headers["x-link-auth"] ?? "");
  const a = Buffer.from(sha256hex(proof), "hex");
  const b = Buffer.from(l.auth_hash, "hex");
  if (!proof || a.length !== b.length || !timingSafeEqual(a, b)) throw httpError(403, "Wrong link or password.");
  return l;
}
