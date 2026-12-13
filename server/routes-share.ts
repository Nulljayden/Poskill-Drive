import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { audit, db, now } from "./db.ts";
import { requireUser } from "./auth.ts";
import { getNode, httpError, isWithin, publicNode, str, UUID_RE, type NodeRow } from "./access.ts";
import { getSettings } from "./settings.ts";
import { getChunk } from "./storage.ts";

const LINK_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");

export function shareRoutes(app: FastifyInstance) {
  // ---------- sharing with another user ----------
  app.get("/api/users/lookup", { preHandler: requireUser, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const email = String((req.query as any).email ?? "").trim().toLowerCase();
    const u = db.prepare("SELECT u.id, u.email, u.name, k.public_key FROM users u JOIN user_keys k ON k.user_id = u.id WHERE u.email = ? AND u.disabled = 0").get(email) as any;
    if (!u || u.id === req.user!.id) return reply.code(404).send({ error: "No user with that email has set up their drive yet." });
    return { id: u.id, email: u.email, name: u.name, publicKey: u.public_key };
  });

  app.post("/api/shares", { preHandler: requireUser }, async (req, reply) => {
    const b = req.body as any;
    const node = getNode(String(b.nodeId));
    if (!node || node.owner_id !== req.user!.id || node.status !== "ready") throw httpError(404, "Not found");
    const recipient = str(b.recipientId, 36, UUID_RE);
    if (recipient === req.user!.id || !db.prepare("SELECT 1 FROM user_keys k JOIN users u ON u.id = k.user_id WHERE k.user_id = ? AND u.disabled = 0").get(recipient)) throw httpError(404, "Recipient not found");
    const id = randomUUID();
    db.prepare(
      "INSERT INTO shares (id, node_id, owner_id, recipient_id, wrapped_key, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(node_id, recipient_id) DO UPDATE SET wrapped_key = excluded.wrapped_key",
    ).run(id, node.id, req.user!.id, recipient, str(b.wrappedKey, 2048), now());
    audit(req.user!.id, "share.created", `to user ${recipient}`, req.ip);
    return reply.code(201).send({ ok: true });
  });

  app.get("/api/shares/incoming", { preHandler: requireUser }, async (req) => {
    const rows = db.prepare(`
      SELECT s.id AS share_id, s.wrapped_key AS share_key, s.created_at AS shared_at, u.email AS owner_email, u.name AS owner_name, n.*
      FROM shares s JOIN nodes n ON n.id = s.node_id JOIN users u ON u.id = s.owner_id
      WHERE s.recipient_id = ? AND n.status = 'ready' AND u.disabled = 0 ORDER BY s.created_at DESC`).all(req.user!.id) as any[];
    return {
      items: rows.map((r) => ({ shareId: r.share_id, shareKey: r.share_key, sharedAt: r.shared_at, ownerEmail: r.owner_email, ownerName: r.owner_name, node: publicNode(r as NodeRow) })),
    };
  });

  app.get("/api/nodes/:id/sharing", { preHandler: requireUser }, async (req) => {
    const node = getNode((req.params as any).id);
    if (!node || node.owner_id !== req.user!.id) throw httpError(404, "Not found");
    const shares = db.prepare("SELECT s.id, s.created_at, u.email, u.name FROM shares s JOIN users u ON u.id = s.recipient_id WHERE s.node_id = ? ORDER BY s.created_at").all(node.id) as any[];
    const links = db.prepare("SELECT id, pw_salt, expires_at, max_downloads, download_count, created_at FROM links WHERE node_id = ? ORDER BY created_at").all(node.id) as any[];
    return {
      shares: shares.map((s) => ({ id: s.id, email: s.email, name: s.name, createdAt: s.created_at })),
      links: links.map((l) => ({ id: l.id, hasPassword: !!l.pw_salt, expiresAt: l.expires_at, maxDownloads: l.max_downloads, downloadCount: l.download_count, createdAt: l.created_at })),
    };
  });

  // Owner revokes, or recipient removes it from their list.
  app.delete("/api/shares/:id", { preHandler: requireUser }, async (req) => {
    const id = String((req.params as any).id);
    const r = db.prepare("DELETE FROM shares WHERE id = ? AND (owner_id = ? OR recipient_id = ?)").run(id, req.user!.id, req.user!.id);
    if (!r.changes) throw httpError(404, "Not found");
    audit(req.user!.id, "share.removed", "", req.ip);
    return { ok: true };
  });

  // ---------- share links ----------
  // The decryption key lives only in the link's #fragment, which browsers never send to the server.
  app.post("/api/links", { preHandler: requireUser }, async (req, reply) => {
    const s = getSettings();
    if (!s.allowLinks) throw httpError(403, "Share links are disabled on this server.");
    const b = req.body as any;
    const node = getNode(String(b.nodeId));
    if (!node || node.owner_id !== req.user!.id || node.status !== "ready") throw httpError(404, "Not found");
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
    db.prepare("INSERT INTO links (id, node_id, owner_id, wrapped_key, auth_hash, pw_salt, expires_at, max_downloads, created_at) VALUES (?,?,?,?,?,?,?,?,?)").run(
      id, node.id, req.user!.id, str(b.wrappedKey, 2048), str(b.authHash, 64, HEX64), pwSalt, expiresAt, maxDl, now(),
    );
    audit(req.user!.id, "link.created", pwSalt ? "password" : "", req.ip);
    return reply.code(201).send({ id });
  });

  app.delete("/api/links/:id", { preHandler: requireUser }, async (req) => {
    const r = db.prepare("DELETE FROM links WHERE id = ? AND owner_id = ?").run(String((req.params as any).id), req.user!.id);
    if (!r.changes) throw httpError(404, "Not found");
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
    return reply.send(await getChunk(node.id, idx));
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
