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

export interface Access {
  node: NodeRow;
  owner: boolean;
  shareId?: string;
  shareNodeId?: string; // the node that was actually shared (this node or a folder above it)
}

export function userAccess(userId: string, nodeId: string): Access | null {
  const node = getNode(nodeId);
  if (!node || node.status !== "ready") return null;
  if (node.owner_id === userId) return { node, owner: true };
  const share = db.prepare(`${ANCESTORS} SELECT s.id, s.node_id FROM shares s JOIN anc ON s.node_id = anc.id WHERE s.recipient_id = ? ORDER BY anc.depth LIMIT 1`).get(nodeId, userId) as
    | { id: string; node_id: string }
    | undefined;
  if (!share) return null;
  return { node, owner: false, shareId: share.id, shareNodeId: share.node_id };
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
