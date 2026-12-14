// Encrypted chunks are stored as plain files: <DATA_DIR>/blobs/<first 2 chars of id>/<id>/<chunk index>.
// After a file is edited, its contents live in a sub-folder per revision: .../<id>/r-<revision id>/<chunk index>.
// They are ciphertext; without the owner's keys they are random bytes.
import { mkdir, rm, writeFile, readFile, stat, rename, readdir } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.ts";

const root = join(config.dataDir, "blobs");
const ID_RE = /^[0-9a-f-]{36}$/;

function dir(nodeId: string, rev: string | null = null) {
  if (!ID_RE.test(nodeId) || (rev !== null && !ID_RE.test(rev))) throw new Error("bad node id");
  const base = join(root, nodeId.slice(0, 2), nodeId);
  return rev ? join(base, `r-${rev}`) : base;
}

export async function putChunk(nodeId: string, index: number, data: Buffer, rev: string | null = null) {
  const d = dir(nodeId, rev);
  await mkdir(d, { recursive: true, mode: 0o700 });
  const tmp = join(d, `${index}.tmp`);
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, join(d, String(index)));
}

export async function getChunk(nodeId: string, index: number, rev: string | null = null): Promise<Buffer> {
  return readFile(join(dir(nodeId, rev), String(index)));
}

export async function chunkSize(nodeId: string, index: number, rev: string | null = null): Promise<number | null> {
  try {
    return (await stat(join(dir(nodeId, rev), String(index)))).size;
  } catch {
    return null;
  }
}

export async function deleteBlobs(nodeId: string) {
  await rm(dir(nodeId), { recursive: true, force: true });
}

/** Deletes one revision's chunks. For the original contents (rev null) only the chunk files are removed, not newer revisions. */
export async function deleteRevisionBlobs(nodeId: string, rev: string | null) {
  if (rev) return rm(dir(nodeId, rev), { recursive: true, force: true });
  let names: string[] = [];
  try { names = await readdir(dir(nodeId)); } catch { return; }
  for (const n of names) if (/^\d+(\.tmp)?$/.test(n)) await rm(join(dir(nodeId), n), { force: true });
}
