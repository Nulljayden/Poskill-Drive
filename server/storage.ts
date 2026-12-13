// Encrypted chunks are stored as plain files: <DATA_DIR>/blobs/<first 2 chars of id>/<id>/<chunk index>.
// They are ciphertext; without the owner's keys they are random bytes.
import { mkdir, rm, writeFile, readFile, stat, rename } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.ts";

const root = join(config.dataDir, "blobs");
const ID_RE = /^[0-9a-f-]{36}$/;

function dir(nodeId: string) {
  if (!ID_RE.test(nodeId)) throw new Error("bad node id");
  return join(root, nodeId.slice(0, 2), nodeId);
}

export async function putChunk(nodeId: string, index: number, data: Buffer) {
  const d = dir(nodeId);
  await mkdir(d, { recursive: true, mode: 0o700 });
  const tmp = join(d, `${index}.tmp`);
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, join(d, String(index)));
}

export async function getChunk(nodeId: string, index: number): Promise<Buffer> {
  return readFile(join(dir(nodeId), String(index)));
}

export async function chunkSize(nodeId: string, index: number): Promise<number | null> {
  try {
    return (await stat(join(dir(nodeId), String(index)))).size;
  } catch {
    return null;
  }
}

export async function deleteBlobs(nodeId: string) {
  await rm(dir(nodeId), { recursive: true, force: true });
}
