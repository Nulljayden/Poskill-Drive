// Every read of a file or folder goes through these checks.
// A user can read a node only if they own it, or it (or a folder above it) was shared with them.
// Being an admin grants NO access to anyone's files.
import { db } from "./db.ts";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const B64_RE = /^[A-Za-z0-9_\-+/]+=*$/;

export interface NodeRow {
  id: string;
  owner_id: string;
  parent_id: string | null;
  type: "file" | "folder";
  enc_meta: string;
  wrapped_key: string;
  size_bytes: number;
  chunk_count: number;
  status: "uploading" | "ready";
  created_at: number;
  updated_at: number;
  created_by: string | null;
  blob_rev: string | null;
}

const ANCESTORS = `
  WITH RECURSIVE anc(id, parent_id, depth) AS (
    SELECT id, parent_id, 0 FROM nodes WHERE id = ?
    UNION ALL
    SELECT n.id, n.parent_id, anc.depth + 1 FROM nodes n JOIN anc ON n.id = anc.parent_id
  )`;

export function getNode(id: string): NodeRow | undefined {
  if (!UUID_RE.test(id)) return undefined;
  return db.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as NodeRow | undefined;
}

/** Ancestors of a node including itself, nearest first. */
export function ancestors(id: string): { id: string; parent_id: string | null; depth: number }[] {
  return db.prepare(`${ANCESTORS} SELECT id, parent_id, depth FROM anc ORDER BY depth`).all(id) as any[];
}

// Permissions on a share. Read is always included.
export const P_READ = 1, P_WRITE = 2, P_DELETE = 4, P_ADMIN = 8, P_ALL = 15;
export const cleanPerms = (p: unknown) => ((Number(p) | P_READ) & P_ALL);

export interface Access {
  node: NodeRow;
  owner: boolean;
  perms: number;        // what this user may do with this node (all of P_ALL for the owner)
  parentPerms: number;  // permissions coming only from folders ABOVE it (needed to delete/move the item itself)
  shareId?: string;
  shareNodeId?: string; // nearest shared item above (or equal to) this node: where the browser's key chain starts
}

export function userAccess(userId: string, nodeId: string): Access | null {
  const node = getNode(nodeId);
  if (!node || node.status !== "ready") return null;
  if (node.owner_id === userId) return { node, owner: true, perms: P_ALL, parentPerms: P_ALL };
  // A user's permissions are the union of every share on this node or any folder above it.
  const rows = db.prepare(`${ANCESTORS}
    SELECT s.id, s.node_id, s.perms, anc.depth FROM shares s JOIN anc ON s.node_id = anc.id
    WHERE s.recipient_id = ? AND s.wrapped_key IS NOT NULL AND s.dismissed = 0 ORDER BY anc.depth`).all(nodeId, userId) as
    { id: string; node_id: string; perms: number; depth: number }[];
  if (!rows.length) return null;
  let perms = 0, parentPerms = 0;
  for (const r of rows) { perms |= r.perms; if (r.depth > 0) parentPerms |= r.perms; }
  return { node, owner: false, perms, parentPerms, shareId: rows[0].id, shareNodeId: rows[0].node_id };
}

/** True if `nodeId` is `rootId` or somewhere inside it. */
export function isWithin(nodeId: string, rootId: string): boolean {
  return !!db.prepare(`${ANCESTORS} SELECT 1 FROM anc WHERE id = ?`).get(nodeId, rootId);
}

/** All nodes under (and including) a node. */
export function subtree(id: string): { id: string; type: string; size_bytes: number; owner_id: string }[] {
  return db.prepare(`
    WITH RECURSIVE sub(id) AS (
      SELECT id FROM nodes WHERE id = ?
      UNION ALL
      SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id
    ) SELECT n.id, n.type, n.size_bytes, n.owner_id FROM nodes n JOIN sub ON n.id = sub.id`).all(id) as any[];
}

export function publicNode(n: NodeRow) {
  return {
    id: n.id,
    parentId: n.parent_id,
    type: n.type,
    encMeta: n.enc_meta,
    wrappedKey: n.wrapped_key,
    size: n.size_bytes,
    chunkCount: n.chunk_count,
    createdAt: n.created_at,
    updatedAt: n.updated_at,
  };
}

export function str(v: unknown, max: number, re: RegExp = B64_RE): string {
  if (typeof v !== "string" || v.length === 0 || v.length > max || !re.test(v)) throw httpError(400, "Invalid request");
  return v;
}

export function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

/** Connects shares that were made before someone's first sign-in to their account. */
export function linkSharesToUser(userId: string, email: string) {
  db.prepare("UPDATE shares SET recipient_id = ? WHERE recipient_email = ? AND recipient_id IS NULL").run(userId, email.toLowerCase());
}
