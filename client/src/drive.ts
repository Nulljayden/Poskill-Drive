import { api, type ApiNode } from "./api";
import * as c from "./crypto";

export interface Meta { name: string; mime?: string; size?: number; mtime?: number; rev?: string }
export interface Item extends ApiNode { meta: Meta; key: c.SymKey; broken?: boolean }
export interface SharedItem extends Item { shareId: string; ownerEmail: string; ownerName: string; sharedAt: number; perms: number }

// Permissions a share can carry. Read is always included.
export const P_READ = 1, P_WRITE = 2, P_DELETE = 4, P_ADMIN = 8, P_ALL = 15;
export const PERM_LABELS: [number, string][] = [[P_READ, "Read"], [P_WRITE, "Write"], [P_DELETE, "Delete"], [P_ADMIN, "Admin"]];
export function permsText(p: number) {
  return PERM_LABELS.filter(([b]) => p & b).map(([, l]) => l).join(", ");
}

/** Someone to share with: found by name in the SSO directory or among people who already signed in. */
export interface Person { email: string; name: string; userId: string | null; publicKey: string | null }

// Security codes seen before, so a silently swapped key is noticed ("trust on first use").
const KNOWN = "poskill:known-keys";
function knownKeys(): Record<string, string> { try { return JSON.parse(localStorage.getItem(KNOWN) ?? "{}"); } catch { return {}; } }
export function rememberKey(email: string, fp: string) { const k = knownKeys(); k[email] = fp; localStorage.setItem(KNOWN, JSON.stringify(k)); }
/** Returns the security code, and whether it differs from the one seen before for this person. */
export async function checkKey(email: string, publicKey: string) {
  const fp = await c.fingerprint(publicKey);
  const prev = knownKeys()[email];
  return { fp, changed: !!prev && prev !== fp };
}

/** The state of an unlocked session. Keys live only in memory and are gone when the tab closes. */
export class Drive {
  keys = new Map<string, c.SymKey>(); // node id -> decrypted node key
  constructor(public vault: c.Vault) {}

  // ---------- reading ----------
  private async decorate(nodes: ApiNode[], parentKey: c.SymKey): Promise<Item[]> {
    const out: Item[] = [];
    for (const n of nodes) {
      try {
        const key = await c.unwrapKey(parentKey, n.wrappedKey, n.id);
        const meta = await c.openMeta<Meta>(key, n.id, n.encMeta);
        this.keys.set(n.id, key);
        out.push({ ...n, key, meta });
      } catch {
        // Ciphertext that fails authentication is shown as damaged instead of being trusted.
        out.push({ ...n, key: null as any, meta: { name: "⚠ Unreadable item" }, broken: true });
      }
    }
    return sortItems(out);
  }

  /** Ensure the key for a folder is known (e.g. after a page reload deep inside a folder). */
  async keyFor(nodeId: string): Promise<{ key: c.SymKey; crumbs: { id: string; name: string }[]; owner: boolean; shareOwner?: string; perms: number; parentPerms: number }> {
    const path = await api.get<{ owner: boolean; perms: number; parentPerms: number; share: any; nodes: ApiNode[] }>(`/api/nodes/${nodeId}/path`);
    let key: c.SymKey;
    const crumbs: { id: string; name: string }[] = [];
    const first = path.nodes[0];
    if (path.owner) key = await c.unwrapKey(this.vault.master, first.wrappedKey, first.id);
    else key = await c.shareUnwrap(this.vault.privateKey, path.share.wrappedKey, c.shareAad(first.id, this.vault.userId));
    for (let i = 0; i < path.nodes.length; i++) {
      const n = path.nodes[i];
      if (i > 0) key = await c.unwrapKey(key, n.wrappedKey, n.id);
      this.keys.set(n.id, key);
      crumbs.push({ id: n.id, name: (await c.openMeta<Meta>(key, n.id, n.encMeta)).name });
    }
    return { key, crumbs, owner: path.owner, shareOwner: path.share?.ownerEmail, perms: path.perms, parentPerms: path.parentPerms };
  }

  /** Re-reads a file's current size/version (it may have been edited since the list was loaded). */
  async refresh(item: Item): Promise<Item> {
    if (item.type !== "file" || item.broken) return item;
    const path = await api.get<{ nodes: ApiNode[] }>(`/api/nodes/${item.id}/path`);
    const n = path.nodes[path.nodes.length - 1];
    if (n.id !== item.id || n.updatedAt === item.updatedAt) return item;
    const meta = await c.openMeta<Meta>(item.key, n.id, n.encMeta);
    Object.assign(item, { ...n, key: item.key, meta });
    return item;
  }

  async list(folderId: string | null): Promise<Item[]> {
    const parentKey = folderId ? this.keys.get(folderId) ?? (await this.keyFor(folderId)).key : this.vault.master;
    const { items } = await api.get<{ items: ApiNode[] }>(`/api/nodes?parent=${folderId ?? "root"}`);
    return this.decorate(items, parentKey);
  }

  async incoming(): Promise<{ items: SharedItem[]; waiting: { shareId: string; ownerEmail: string; ownerName: string; sharedAt: number }[] }> {
    const r = await api.get<{ items: { shareId: string; shareKey: string; perms: number; ownerEmail: string; ownerName: string; sharedAt: number; node: ApiNode }[]; waiting: any[] }>("/api/shares/incoming");
    const out: SharedItem[] = [];
    for (const s of r.items) {
      const extra = { shareId: s.shareId, ownerEmail: s.ownerEmail, ownerName: s.ownerName, sharedAt: s.sharedAt, perms: s.perms };
      try {
        const key = await c.shareUnwrap(this.vault.privateKey, s.shareKey, c.shareAad(s.node.id, this.vault.userId));
        const meta = await c.openMeta<Meta>(key, s.node.id, s.node.encMeta);
        this.keys.set(s.node.id, key);
        out.push({ ...s.node, key, meta, ...extra });
      } catch {
        out.push({ ...s.node, key: null as any, meta: { name: "⚠ Unreadable share" }, broken: true, ...extra });
      }
    }
    return { items: out, waiting: r.waiting };
  }

  // ---------- writing ----------
  private parentKey(parentId: string | null) {
    const k = parentId ? this.keys.get(parentId) : this.vault.master;
    if (!k) throw new Error("Folder key not loaded");
    return k;
  }

  async createFolder(parentId: string | null, name: string) {
    const id = crypto.randomUUID();
    const key = await c.newSymKey();
    await api.post("/api/folders", { id, parentId, encMeta: await c.sealMeta(key, id, { name }), wrappedKey: await c.wrapKey(this.parentKey(parentId), key, id) });
    this.keys.set(id, key);
    return id;
  }

  async upload(parentId: string | null, file: File, onProgress: (done: number, total: number) => void = () => {}, signal?: AbortSignal) {
    const id = crypto.randomUUID();
    const key = await c.newSymKey();
    const count = c.chunkCountFor(file.size);
    const meta: Meta = { name: file.name, mime: file.type || "application/octet-stream", size: file.size, mtime: file.lastModified };
    await api.post("/api/files", {
      id, parentId, chunkCount: count, size: c.cipherSizeFor(file.size),
      encMeta: await c.sealMeta(key, id, meta), wrappedKey: await c.wrapKey(this.parentKey(parentId), key, id),
    });
    try {
      for (let i = 0; i < count; i++) {
        if (signal?.aborted) throw new DOMException("Upload cancelled", "AbortError");
        const plain = new Uint8Array(await file.slice(i * c.CHUNK_SIZE, (i + 1) * c.CHUNK_SIZE).arrayBuffer());
        const sealed = await c.encryptChunk(key, id, i, count, plain);
        await withRetry(() => api.put(`/api/files/${id}/chunks/${i}`, sealed));
        onProgress(Math.min(file.size, (i + 1) * c.CHUNK_SIZE), file.size);
      }
      await api.post(`/api/files/${id}/complete`);
    } catch (e) {
      await api.del(`/api/nodes/${id}`).catch(() => {});
      throw e;
    }
    return id;
  }

  async rename(item: Item, name: string) {
    await api.patch(`/api/nodes/${item.id}`, { encMeta: await c.sealMeta(item.key, item.id, { ...item.meta, name }) });
  }

  async move(item: Item, newParentId: string | null) {
    // Re-encrypt this item's key under the destination folder's key.
    await api.patch(`/api/nodes/${item.id}`, { parentId: newParentId ?? "root", wrappedKey: await c.wrapKey(this.parentKey(newParentId), item.key, item.id) });
  }

  remove(item: Item) {
    return api.del(`/api/nodes/${item.id}`);
  }

  /** Replaces a file's contents (same id and key, so shares and links keep working).
   *  `baseUpdatedAt` makes the save fail with 409 if someone else changed the file meanwhile. */
  async replaceContents(item: Item, data: Blob, baseUpdatedAt?: number, onProgress?: (done: number, total: number) => void) {
    const rev = crypto.randomUUID();
    const size = data.size;
    const count = c.chunkCountFor(size);
    const meta: Meta = { ...item.meta, size, mtime: Date.now(), rev };
    await api.post(`/api/files/${item.id}/revisions`, { id: rev, chunkCount: count, size: c.cipherSizeFor(size), encMeta: await c.sealMeta(item.key, item.id, meta) });
    try {
      for (let i = 0; i < count; i++) {
        const plain = new Uint8Array(await data.slice(i * c.CHUNK_SIZE, (i + 1) * c.CHUNK_SIZE).arrayBuffer());
        const sealed = await c.encryptChunk(item.key, item.id, i, count, plain, rev);
        await withRetry(() => api.put(`/api/files/${item.id}/revisions/${rev}/chunks/${i}`, sealed));
        onProgress?.(Math.min(size, (i + 1) * c.CHUNK_SIZE), size);
      }
      const r = await api.post<{ updatedAt: number }>(`/api/files/${item.id}/revisions/${rev}/complete`, { baseUpdatedAt: baseUpdatedAt ?? null });
      item.meta = meta;
      item.size = c.cipherSizeFor(size);
      item.chunkCount = count;
      item.updatedAt = r.updatedAt;
    } catch (e) {
      await api.del(`/api/files/${item.id}/revisions/${rev}`).catch(() => {});
      throw e;
    }
  }

  // ---------- sharing ----------
  /** Shares with a person. If they've set up their account, the item's key is encrypted to them now;
   *  otherwise the share waits and is finished automatically (see completePending) after they sign in. */
  async shareWith(item: Item, p: Person, perms: number) {
    let wrappedKey: string | undefined;
    if (p.userId && p.publicKey) {
      wrappedKey = await c.shareWrap(p.publicKey, item.key, c.shareAad(item.id, p.userId));
      rememberKey(p.email, await c.fingerprint(p.publicKey));
    }
    await api.post("/api/shares", { nodeId: item.id, email: p.email, name: p.name, perms, wrappedKey });
  }

  shareWithGroup(item: Item, g: { id: string; name: string }, perms: number) {
    return api.post("/api/group-shares", { nodeId: item.id, groupId: g.id, groupName: g.name, perms });
  }

  /** Encrypts item keys for people who were invited before they had set up their account
   *  (or who joined a shared group). Only runs for items this user owns or manages.
   *  A person whose security code changed is skipped and reported instead. */
  async completePending(): Promise<{ done: number; skipped: string[] }> {
    const { items } = await api.get<{ items: { shareId: string; nodeId: string; recipientId: string; email: string; publicKey: string }[] }>("/api/shares/to-complete");
    let done = 0;
    const skipped: string[] = [];
    for (const t of items) {
      try {
        const { fp, changed } = await checkKey(t.email, t.publicKey);
        if (changed) { skipped.push(t.email); continue; }
        const key = this.keys.get(t.nodeId) ?? (await this.keyFor(t.nodeId)).key;
        const wrappedKey = await c.shareWrap(t.publicKey, key, c.shareAad(t.nodeId, t.recipientId));
        await api.post(`/api/shares/${t.shareId}/complete`, { wrappedKey });
        rememberKey(t.email, fp);
        done++;
      } catch { /* try again next time */ }
    }
    return { done, skipped };
  }

  async createLink(item: Item, opts: { password: string | null; expiresAt: number | null; maxDownloads: number | null }) {
    const l = await c.createLink(item.id, item.key, opts.password);
    await api.post("/api/links", { ...l.payload, expiresAt: opts.expiresAt, maxDownloads: opts.maxDownloads });
    return `${location.origin}/s/${l.id}#${l.fragment}`;
  }
}

/** Downloads and decrypts a file, verifying every chunk. Works for owners, share recipients and links. */
export async function fetchFile(item: { id: string; chunkCount: number; key: c.SymKey; meta: Meta }, chunkUrl: (i: number) => string, headers: Record<string, string> = {}, onProgress?: (done: number, total: number) => void): Promise<Uint8Array[]> {
  const parts: Uint8Array[] = [];
  for (let i = 0; i < item.chunkCount; i++) {
    const sealed = await withRetry(() => api.get<Uint8Array>(chunkUrl(i), headers));
    parts.push(await c.decryptChunk(item.key, item.id, i, item.chunkCount, sealed, item.meta.rev));
    onProgress?.(i + 1, item.chunkCount);
  }
  const total = parts.reduce((t, p) => t + p.length, 0);
  if (item.meta.size !== undefined && total !== item.meta.size) throw new Error("File is incomplete or was tampered with");
  return parts;
}

export function saveParts(parts: Uint8Array[], name: string) {
  // Always application/octet-stream: the browser never renders downloaded content inside this site.
  const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_") || "download";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// Types that are safe to show inside the page. HTML, SVG, PDF etc. are never rendered, only downloaded.
const PREVIEW: Record<string, "image" | "video" | "audio" | "text"> = {
  "image/png": "image", "image/jpeg": "image", "image/gif": "image", "image/webp": "image", "image/avif": "image",
  "video/mp4": "video", "video/webm": "video", "video/quicktime": "video",
  "audio/mpeg": "audio", "audio/mp4": "audio", "audio/ogg": "audio", "audio/wav": "audio", "audio/webm": "audio", "audio/x-m4a": "audio",
  "text/plain": "text", "text/markdown": "text", "text/csv": "text", "application/json": "text",
};
const EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", wav: "audio/wav",
  txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", log: "text/plain",
};
export function previewKind(meta: Meta): { kind: "image" | "video" | "audio" | "text"; mime: string } | null {
  const ext = meta.name.split(".").pop()?.toLowerCase() ?? "";
  const mime = PREVIEW[meta.mime ?? ""] ? meta.mime! : EXT[ext];
  return mime && PREVIEW[mime] ? { kind: PREVIEW[mime], mime } : null;
}
/** A sensible content type from a file name (used for files created from archives). */
export function mimeFor(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return EXT[ext] ?? MORE_TYPES[ext] ?? "application/octet-stream";
}
const MORE_TYPES: Record<string, string> = {
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar", html: "text/html", htm: "text/html",
  css: "text/css", js: "text/javascript", xml: "application/xml", yaml: "application/yaml", yml: "application/yaml", svg: "image/svg+xml",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function iconFor(item: { type: string; meta: Meta }) {
  if (item.type === "folder") return "folder";
  return previewKind(item.meta)?.kind ?? "file";
}

export function sortItems<T extends { type: string; meta: Meta }>(items: T[]): T[] {
  return items.sort((a, b) => (a.type === b.type ? a.meta.name.localeCompare(b.meta.name, undefined, { numeric: true, sensitivity: "base" }) : a.type === "folder" ? -1 : 1));
}

async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e: any) {
      if (i >= tries - 1 || (e.status && e.status < 500 && e.status !== 429)) throw e;
      await new Promise((r) => setTimeout(r, 800 * 2 ** i));
    }
  }
}
