import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { config, MAX_CHUNK_BYTES, CHUNK_OVERHEAD } from "./config.ts";
import { audit, db, now } from "./db.ts";
import { requireUser } from "./auth.ts";
import { ancestors, getNode, httpError, isWithin, P_ALL, P_DELETE, P_WRITE, publicNode, str, subtree, userAccess, UUID_RE, type NodeRow } from "./access.ts";
import { effectiveQuota, getSettings, releaseSpace, reserveSpace } from "./settings.ts";
import { chunkSize, deleteBlobs, getChunk, putChunk } from "./storage.ts";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const META_MAX = 64 * 1024;
const KEY_MAX = 2048;

export function driveRoutes(app: FastifyInstance) {
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: MAX_CHUNK_BYTES }, (_req, body, done) => done(null, body));

  // ---------- account ----------
  app.get("/api/me", { preHandler: requireUser }, async (req) => {
    const u = req.user!;
    const hasKeys = !!db.prepare("SELECT 1 FROM user_keys WHERE user_id = ?").get(u.id);
    const s = getSettings();
    return {
      id: u.id, email: u.email, name: u.name, isAdmin: !!u.is_admin, hasKeys,
      usedBytes: u.used_bytes, quotaBytes: effectiveQuota(u.quota_bytes),
      maxFileBytes: s.maxFileBytes, allowLinks: s.allowLinks, maxLinkDays: s.maxLinkDays,
      chunkSize: config.chunkPlainBytes,
    };
  });

  app.get("/api/keys", { preHandler: requireUser }, async (req, reply) => {
    const k = db.prepare("SELECT public_key, enc_private_key, kdf, wrapped_mk_pass, wrapped_mk_recovery FROM user_keys WHERE user_id = ?").get(req.user!.id) as any;
    if (!k) return reply.code(404).send({ error: "No keys yet" });
    return { publicKey: k.public_key, encPrivateKey: k.enc_private_key, kdf: JSON.parse(k.kdf), wrappedMkPass: k.wrapped_mk_pass, wrappedMkRecovery: k.wrapped_mk_recovery };
  });

  // Called once, the first time a user sets up their vault.
  app.post("/api/keys", { preHandler: requireUser }, async (req, reply) => {
    const b = req.body as any;
    const row = {
      pub: str(b.publicKey, 512), priv: str(b.encPrivateKey, 1024), kdf: kdfJson(b.kdf),
      pass: str(b.wrappedMkPass, KEY_MAX), rec: str(b.wrappedMkRecovery, KEY_MAX), proof: str(b.keyProof, 128),
    };
    const res = db.prepare(
      "INSERT OR IGNORE INTO user_keys (user_id, public_key, enc_private_key, kdf, wrapped_mk_pass, wrapped_mk_recovery, key_proof_hash, updated_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run(req.user!.id, row.pub, row.priv, row.kdf, row.pass, row.rec, sha256(row.proof), now());
    if (res.changes === 0) return reply.code(409).send({ error: "Keys already exist" });
    audit(req.user!.id, "vault.created", "", req.ip);
    return { ok: true };
  });

  // Change passphrase or recovery key. Requires proof that the caller has unlocked the vault,
  // so a stolen session cookie alone cannot lock a user out of their own data.
  app.patch("/api/keys", { preHandler: requireUser, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = req.body as any;
    const k = db.prepare("SELECT key_proof_hash FROM user_keys WHERE user_id = ?").get(req.user!.id) as { key_proof_hash: string } | undefined;
    if (!k || sha256(str(b.keyProof, 128)) !== k.key_proof_hash) return reply.code(403).send({ error: "Vault proof failed" });
    if (b.wrappedMkPass) db.prepare("UPDATE user_keys SET wrapped_mk_pass = ?, kdf = ?, updated_at = ? WHERE user_id = ?").run(str(b.wrappedMkPass, KEY_MAX), kdfJson(b.kdf), now(), req.user!.id);
    if (b.wrappedMkRecovery) db.prepare("UPDATE user_keys SET wrapped_mk_recovery = ?, updated_at = ? WHERE user_id = ?").run(str(b.wrappedMkRecovery, KEY_MAX), now(), req.user!.id);
    audit(req.user!.id, b.wrappedMkPass ? "vault.passphrase_changed" : "vault.recovery_changed", "", req.ip);
    return { ok: true };
  });

  // ---------- browsing ----------
  app.get("/api/nodes", { preHandler: requireUser }, async (req) => {
    const parent = String((req.query as any).parent ?? "root");
    const uid = req.user!.id;
    if (parent === "root") {
      const rows = db.prepare("SELECT * FROM nodes WHERE owner_id = ? AND parent_id IS NULL AND status = 'ready'").all(uid) as NodeRow[];
      return { items: rows.map(publicNode) };
    }
    const acc = userAccess(uid, parent);
    if (!acc || acc.node.type !== "folder") throw httpError(404, "Not found");
    const rows = db.prepare("SELECT * FROM nodes WHERE parent_id = ? AND status = 'ready'").all(parent) as NodeRow[];
    return { items: rows.map(publicNode), perms: acc.perms };
  });

  // The chain of folders from the top (of the drive, or of the share) down to a node,
  // so the browser can unwrap each key in turn.
  app.get("/api/nodes/:id/path", { preHandler: requireUser }, async (req) => {
    const id = (req.params as any).id;
    const acc = userAccess(req.user!.id, id);
    if (!acc) throw httpError(404, "Not found");
    const chain = ancestors(id).reverse(); // top first
    let start = 0;
    let share: any = null;
    if (!acc.owner) {
      start = chain.findIndex((a) => a.id === acc.shareNodeId);
      const s = db.prepare("SELECT s.id, s.wrapped_key, u.email FROM shares s JOIN users u ON u.id = s.owner_id WHERE s.id = ?").get(acc.shareId) as any;
      share = { id: s.id, wrappedKey: s.wrapped_key, ownerEmail: s.email };
    }
    const nodes = chain.slice(start).map((a) => publicNode(getNode(a.id)!));
    return { owner: acc.owner, perms: acc.perms, parentPerms: acc.parentPerms, share, nodes };
  });

  // ---------- creating ----------
  app.post("/api/folders", { preHandler: requireUser }, async (req, reply) => {
    const b = req.body as any;
    const id = str(b.id, 36, UUID_RE);
    const { parentId, ownerId } = writableParent(req.user!.id, b.parentId);
    insertNode({ id, owner: ownerId, createdBy: req.user!.id, parentId, type: "folder", meta: str(b.encMeta, META_MAX), key: str(b.wrappedKey, KEY_MAX), size: 0, chunks: 0, status: "ready" });
    return reply.code(201).send({ id });
  });

  app.post("/api/files", { preHandler: requireUser, config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = req.body as any;
    const id = str(b.id, 36, UUID_RE);
    const { parentId, ownerId } = writableParent(req.user!.id, b.parentId);
    const chunks = Number(b.chunkCount);
    const size = Number(b.size);
    if (!Number.isSafeInteger(chunks) || chunks < 1 || !Number.isSafeInteger(size) || size < chunks * CHUNK_OVERHEAD || size > chunks * MAX_CHUNK_BYTES) throw httpError(400, "Invalid size");
    const meta = str(b.encMeta, META_MAX), key = str(b.wrappedKey, KEY_MAX);
    // Files added to someone else's shared folder count against the folder owner's quota.
    reserveSpace(ownerId, size);
    try {
      insertNode({ id, owner: ownerId, createdBy: req.user!.id, parentId, type: "file", meta, key, size, chunks, status: "uploading" });
    } catch (e) {
      releaseSpace(ownerId, size);
      throw e;
    }
    return reply.code(201).send({ id });
  });

  app.put("/api/files/:id/chunks/:n", { preHandler: requireUser, bodyLimit: MAX_CHUNK_BYTES, config: { rateLimit: { max: 2000, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { id, n } = req.params as any;
    const node = getNode(id);
    const idx = Number(n);
    if (!node || uploader(node) !== req.user!.id || node.status !== "uploading") throw httpError(404, "Not found");
    if (!Number.isInteger(idx) || idx < 0 || idx >= node.chunk_count) throw httpError(400, "Bad chunk index");
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || body.length <= CHUNK_OVERHEAD || body.length > MAX_CHUNK_BYTES) throw httpError(400, "Bad chunk");
    await putChunk(id, idx, body);
    db.prepare("UPDATE nodes SET updated_at = ? WHERE id = ?").run(now(), id); // keeps long uploads from being cleaned up
    return reply.code(204).send();
  });

  app.post("/api/files/:id/complete", { preHandler: requireUser }, async (req) => {
    const id = (req.params as any).id;
    const node = getNode(id);
    if (!node || uploader(node) !== req.user!.id || node.status !== "uploading") throw httpError(404, "Not found");
    let total = 0;
    for (let i = 0; i < node.chunk_count; i++) {
      const s = await chunkSize(id, i);
      if (s === null) throw httpError(400, `Chunk ${i} missing`);
      total += s;
    }
    if (total !== node.size_bytes) throw httpError(400, "Uploaded size does not match");
    db.prepare("UPDATE nodes SET status = 'ready', updated_at = ? WHERE id = ?").run(now(), id);
    return { ok: true };
  });

  app.get("/api/files/:id/chunks/:n", { preHandler: requireUser, config: { rateLimit: { max: 3000, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { id, n } = req.params as any;
    const acc = userAccess(req.user!.id, id);
    const idx = Number(n);
    if (!acc || acc.node.type !== "file") throw httpError(404, "Not found");
    if (!Number.isInteger(idx) || idx < 0 || idx >= acc.node.chunk_count) throw httpError(400, "Bad chunk index");
    reply.header("Content-Type", "application/octet-stream").header("Cache-Control", "no-store");
    return reply.send(await getChunk(id, idx));
  });

  // ---------- changing ----------
  app.patch("/api/nodes/:id", { preHandler: requireUser }, async (req) => {
    const id = (req.params as any).id;
    const b = req.body as any;
    const acc = userAccess(req.user!.id, id);
    if (!acc) throw httpError(404, "Not found");
    if (b.encMeta !== undefined) {
      if (!(acc.perms & P_WRITE)) throw httpError(403, "You can only view this item.");
      db.prepare("UPDATE nodes SET enc_meta = ?, updated_at = ? WHERE id = ?").run(str(b.encMeta, META_MAX), now(), id);
    }
    if (b.parentId !== undefined) {
      // Moving re-encrypts the node key under the new parent's key (done in the browser).
      // Collaborators can move things around inside a shared folder, but not move the shared item itself.
      if (!(acc.parentPerms & P_WRITE)) throw httpError(403, "You can't move this item.");
      const { parentId, ownerId } = writableParent(req.user!.id, b.parentId);
      if (ownerId !== acc.node.owner_id) throw httpError(400, "Items can only be moved within the owner's drive.");
      if (parentId && isWithin(parentId, id)) throw httpError(400, "Cannot move a folder into itself");
      db.prepare("UPDATE nodes SET parent_id = ?, wrapped_key = ?, updated_at = ? WHERE id = ?").run(parentId, str(b.wrappedKey, KEY_MAX), now(), id);
    }
    return { ok: true };
  });

  app.delete("/api/nodes/:id", { preHandler: requireUser }, async (req) => {
    const id = (req.params as any).id;
    const node = getNode(id);
    if (!node) throw httpError(404, "Not found");
    const acc = userAccess(req.user!.id, id);
    // Allowed: the owner; someone with delete permission from a shared folder above it;
    // or the person whose own upload was interrupted.
    const ok = node.owner_id === req.user!.id || (acc && acc.parentPerms & P_DELETE) || (node.status === "uploading" && uploader(node) === req.user!.id);
    if (!ok) throw httpError(acc ? 403 : 404, acc ? "You don't have permission to delete this." : "Not found");
    await deleteTree(id);
    return { ok: true };
  });
}

export async function deleteTree(id: string) {
  const all = subtree(id);
  const node = getNode(id);
  if (!node) return;
  const bytes = all.reduce((t, n) => t + n.size_bytes, 0);
  db.transaction(() => {
    db.prepare("DELETE FROM nodes WHERE id = ?").run(id); // children, shares and links cascade
    releaseSpace(node.owner_id, bytes);
  })();
  for (const n of all) if (n.type === "file") await deleteBlobs(n.id);
}

const uploader = (n: NodeRow) => n.created_by ?? n.owner_id;

/** Where new items may be created: the user's own top level, or a folder they own or may write to. */
function writableParent(userId: string, parentId: unknown): { parentId: string | null; ownerId: string } {
  if (parentId === null || parentId === undefined || parentId === "root") return { parentId: null, ownerId: userId };
  const acc = userAccess(userId, String(parentId));
  if (!acc || acc.node.type !== "folder") throw httpError(404, "Folder not found");
  if (!(acc.perms & P_WRITE)) throw httpError(403, "You can only view this folder.");
  return { parentId: acc.node.id, ownerId: acc.node.owner_id };
}

function insertNode(n: { id: string; owner: string; createdBy: string; parentId: string | null; type: string; meta: string; key: string; size: number; chunks: number; status: string }) {
  const t = now();
  try {
    db.prepare("INSERT INTO nodes (id, owner_id, parent_id, type, enc_meta, wrapped_key, size_bytes, chunk_count, status, created_at, updated_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").run(
      n.id, n.owner, n.parentId, n.type, n.meta, n.key, n.size, n.chunks, n.status, t, t, n.createdBy,
    );
  } catch (e: any) {
    if (String(e.code).startsWith("SQLITE_CONSTRAINT")) throw httpError(409, "Already exists");
    throw e;
  }
}

function kdfJson(k: any): string {
  if (!k || typeof k !== "object") throw httpError(400, "Invalid kdf");
  const out = { alg: "argon2id", salt: str(k.salt, 64), m: Number(k.m), t: Number(k.t), p: Number(k.p) };
  if (out.m < 19456 || out.m > 1048576 || out.t < 2 || out.t > 20 || out.p < 1 || out.p > 8) throw httpError(400, "KDF parameters too weak or too large");
  return JSON.stringify(out);
}

/** Removes uploads that were started but never finished. */
export async function cleanupStaleUploads() {
  const stale = db.prepare("SELECT id FROM nodes WHERE status = 'uploading' AND updated_at < ?").all(now() - 24 * 3600_000) as { id: string }[];
  for (const s of stale) await deleteTree(s.id);
}
