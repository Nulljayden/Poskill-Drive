// Everyday file operations — zip, unzip, copy, folder upload. Because files are end-to-end encrypted,
// all of this happens here in the browser: files are decrypted, processed and re-encrypted locally.
// The server only ever sees encrypted chunks.
import { Gunzip, Unzip, UnzipInflate, Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { Drive, fetchFile, mimeFor, type Item } from "./drive";

type Progress = (done: number, total: number) => void;
const chunkUrl = (id: string) => (i: number) => `/api/files/${id}/chunks/${i}`;
const tick = () => new Promise((r) => setTimeout(r, 0)); // let the page repaint during long work
const checkAbort = (signal?: AbortSignal) => { if (signal?.aborted) throw new DOMException("Cancelled", "AbortError"); };

/** "Report.txt" → "Report (2).txt" if that name is taken. */
export function uniqueName(taken: Iterable<string>, name: string): string {
  const set = new Set([...taken].map((n) => n.toLowerCase()));
  if (!set.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let i = 2; ; i++) if (!set.has(`${base} (${i})${ext}`.toLowerCase())) return `${base} (${i})${ext}`;
}

/** Cleans a path from an archive or a dropped folder: no "..", no empty parts, no absolute paths. */
export function safePath(p: string): string[] {
  return p.split(/[\\/]+/).map((s) => s.replace(/[\u0000-\u001f]/g, "").trim()).filter((s) => s && s !== "." && s !== "..").map((s) => s.slice(0, 255));
}
const JUNK = (parts: string[]) => parts[0] === "__MACOSX" || parts[parts.length - 1] === ".DS_Store" || parts[parts.length - 1] === "Thumbs.db";

// ---------- walking folders ----------
interface Entry { path: string; item: Item }
async function walk(drive: Drive, items: Item[], prefix = ""): Promise<{ files: Entry[]; dirs: string[] }> {
  const files: Entry[] = [], dirs: string[] = [];
  for (const it of items) {
    if (it.broken) continue;
    const path = prefix + it.meta.name;
    if (it.type === "file") files.push({ path, item: it });
    else {
      dirs.push(path + "/");
      const sub = await walk(drive, await drive.list(it.id), path + "/");
      files.push(...sub.files); dirs.push(...sub.dirs);
    }
  }
  return { files, dirs };
}

// ---------- making a zip ----------
// Already-compressed formats are stored as-is (compressing them again only wastes time).
const STORED = /\.(jpe?g|png|gif|webp|avif|heic|heif|mp4|m4v|mov|mkv|webm|avi|mp3|m4a|aac|ogg|opus|flac|zip|gz|tgz|bz2|xz|zst|7z|rar|docx|xlsx|pptx|odt|ods|odp|epub|jar|apk)$/i;
const ZIP_LIMIT = 4 * 1024 ** 3 - 64 * 1024 ** 2; // plain zip format tops out at 4 GB

export async function makeZip(drive: Drive, items: Item[], onProgress: Progress = () => {}, signal?: AbortSignal): Promise<Blob> {
  const { files, dirs } = await walk(drive, items);
  const total = files.reduce((t, f) => t + (f.item.meta.size ?? 0), 0);
  if (total > ZIP_LIMIT) throw new Error("That's more than 4 GB — too big for a zip file. Select fewer items.");
  const out: Uint8Array[] = [];
  let error: Error | null = null;
  let finished!: () => void;
  const ended = new Promise<void>((r) => (finished = r));
  const zip = new Zip((err, data, final) => {
    if (err) error = err as any;
    else out.push(data);
    if (final || err) finished();
  });
  for (const d of dirs) { const e = new ZipPassThrough(d); zip.add(e); e.push(new Uint8Array(0), true); }
  let done = 0;
  for (const f of files) {
    checkAbort(signal);
    const entry = STORED.test(f.path) ? new ZipPassThrough(f.path) : new ZipDeflate(f.path, { level: 6 });
    if (f.item.meta.mtime) entry.mtime = new Date(f.item.meta.mtime);
    zip.add(entry);
    await drive.refresh(f.item);
    const parts = await fetchFile(f.item, chunkUrl(f.item.id));
    if (!parts.length) entry.push(new Uint8Array(0), true);
    for (let i = 0; i < parts.length; i++) {
      entry.push(parts[i], i === parts.length - 1);
      done += parts[i].length;
      onProgress(done, total);
      await tick();
      checkAbort(signal);
    }
    if (error) throw error;
  }
  zip.end();
  await ended;
  if (error) throw error;
  return new Blob(out as BlobPart[], { type: "application/zip" });
}

// ---------- extracting ----------
export const archiveKind = (name: string): "zip" | "tar" | "tgz" | "gz" | null => {
  const n = name.toLowerCase();
  if (n.endsWith(".zip")) return "zip";
  if (n.endsWith(".tar.gz") || n.endsWith(".tgz")) return "tgz";
  if (n.endsWith(".tar")) return "tar";
  if (n.endsWith(".gz")) return "gz";
  return null;
};

export interface ExtractOpts {
  maxBytes: number;          // stop if the archive expands beyond this (protects against "zip bombs")
  maxFileBytes: number;      // largest single file the server accepts (0 = no limit)
  onProgress?: (text: string) => void;
  signal?: AbortSignal;
}

/** Creates folders as needed under `rootId` and uploads files into them. */
class TreeWriter {
  private folders = new Map<string, string | null>();
  files = 0; bytes = 0;
  constructor(private drive: Drive, private rootId: string | null, private opts: ExtractOpts) { this.folders.set("", rootId); }
  async folder(parts: string[]): Promise<string | null> {
    let path = "";
    let id = this.rootId;
    for (const p of parts) {
      path = path ? `${path}/${p}` : p;
      if (!this.folders.has(path)) this.folders.set(path, await this.drive.createFolder(id, p));
      id = this.folders.get(path)!;
    }
    return id;
  }
  async file(rawPath: string, data: Blob, mtime?: number) {
    checkAbort(this.opts.signal);
    const parts = safePath(rawPath);
    if (!parts.length || JUNK(parts)) return;
    if (this.opts.maxFileBytes > 0 && data.size > this.opts.maxFileBytes) throw new Error(`${parts.join("/")} is larger than the maximum file size allowed.`);
    const name = parts.pop()!;
    const parent = await this.folder(parts);
    await this.drive.upload(parent, new File([data], name, { type: mimeFor(name), lastModified: mtime ?? Date.now() }), undefined, this.opts.signal);
    this.files++;
    this.opts.onProgress?.(`${this.files} file${this.files === 1 ? "" : "s"} extracted`);
  }
  count(n: number) {
    this.bytes += n;
    if (this.bytes > this.opts.maxBytes) throw new Error("This archive expands to more than the space you have left, so it was stopped.");
  }
}

/** Extracts an archive into a new folder next to it (or, for a single .gz file, the file itself). */
export async function extractArchive(drive: Drive, item: Item, parentId: string | null, siblingNames: string[], opts: ExtractOpts): Promise<number> {
  const kind = archiveKind(item.meta.name);
  if (!kind) throw new Error("This isn't a supported archive (.zip, .tar, .tar.gz, .tgz, .gz).");
  opts.onProgress?.("Decrypting…");
  await drive.refresh(item);
  const parts = await fetchFile(item, chunkUrl(item.id));
  const base = item.meta.name.replace(/\.(zip|tar\.gz|tgz|tar|gz)$/i, "") || "Extracted";

  if (kind === "gz") {
    const plain = await gunzip(parts, opts);
    const w = new TreeWriter(drive, parentId, opts);
    await w.file(uniqueName(siblingNames, base), plain);
    return 1;
  }
  const destId = await drive.createFolder(parentId, uniqueName(siblingNames, base));
  const w = new TreeWriter(drive, destId, opts);
  if (kind === "zip") await unzipInto(parts, w, opts);
  else await untarInto(kind === "tgz" ? await gunzip(parts, opts) : new Blob(parts as BlobPart[]), w);
  return w.files;
}

async function gunzip(parts: Uint8Array[], opts: ExtractOpts): Promise<Blob> {
  const out: Uint8Array[] = [];
  let size = 0;
  const g = new Gunzip((data) => {
    size += data.length;
    if (size > opts.maxBytes) throw new Error("This archive expands to more than the space you have left, so it was stopped.");
    out.push(data);
  });
  for (let i = 0; i < parts.length; i++) {
    g.push(parts[i], i === parts.length - 1);
    await tick();
    checkAbort(opts.signal);
  }
  return new Blob(out as BlobPart[]);
}

async function unzipInto(parts: Uint8Array[], w: TreeWriter, opts: ExtractOpts) {
  const ready: { name: string; data: Uint8Array[] }[] = [];
  let error: Error | null = null;
  let entries = 0;
  const uz = new Unzip((file) => {
    if (++entries > 50_000) { error = new Error("This archive has too many files."); return; }
    if (file.name.endsWith("/")) { ready.push({ name: file.name, data: [] }); return; }
    const chunks: Uint8Array[] = [];
    file.ondata = (err, data, final) => {
      if (err) { error = new Error(`Can't extract ${file.name}: ${err.message}`); return; }
      try { w.count(data.length); } catch (e: any) { error = e; return; }
      chunks.push(data);
      if (final) ready.push({ name: file.name, data: chunks });
    };
    try { file.start(); } catch (e: any) { error = new Error(`Can't extract ${file.name}: ${e.message}`); }
  });
  uz.register(UnzipInflate);
  const drain = async () => {
    while (ready.length) {
      const f = ready.shift()!;
      if (f.name.endsWith("/")) { const p = safePath(f.name); if (p.length && !JUNK(p)) await w.folder(p); }
      else await w.file(f.name, new Blob(f.data as BlobPart[]));
    }
  };
  for (let i = 0; i < parts.length; i++) {
    // Feed in pieces so big archives don't freeze the page.
    for (let o = 0; o < parts[i].length; o += 1024 * 1024) {
      uz.push(parts[i].subarray(o, o + 1024 * 1024), i === parts.length - 1 && o + 1024 * 1024 >= parts[i].length);
      if (error) throw error;
      await drain();
      await tick();
    }
  }
  if (error) throw error;
  await drain();
  if (!entries) throw new Error("This zip file is empty or damaged.");
}

// A small reader for .tar files (ustar, GNU long names and PAX headers).
async function untarInto(tar: Blob, w: TreeWriter) {
  const dec = new TextDecoder();
  const field = (b: Uint8Array, a: number, z: number) => dec.decode(b.subarray(a, z)).replace(/\0[\s\S]*$/, "");
  const num = (b: Uint8Array, a: number, z: number) => {
    if (b[a] & 0x80) { let n = 0; for (let i = a + 1; i < z; i++) n = n * 256 + b[i]; return n; } // base-256 for huge files
    return parseInt(field(b, a, z).trim() || "0", 8);
  };
  let off = 0, longName: string | null = null, pax: Record<string, string> = {};
  let sawHeader = false;
  while (off + 512 <= tar.size) {
    const hdr = new Uint8Array(await tar.slice(off, off + 512).arrayBuffer());
    if (hdr.every((b) => b === 0)) break;
    // Header checksum: catches files that aren't really tar.
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : hdr[i];
    if (sum !== num(hdr, 148, 156)) throw new Error(sawHeader ? "This tar file is damaged." : "This isn't a valid tar file.");
    sawHeader = true;
    const size = num(hdr, 124, 136);
    const type = String.fromCharCode(hdr[156] || 48);
    const start = off + 512;
    off = start + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = dec.decode(await tar.slice(start, start + size).arrayBuffer()).replace(/\0+$/, ""); continue; }
    if (type === "x" || type === "g") {
      if (type === "x") {
        const text = dec.decode(await tar.slice(start, start + size).arrayBuffer());
        for (const m of text.matchAll(/\d+ ([^=]+)=([^\n]*)\n/g)) pax[m[1]] = m[2];
      }
      continue;
    }
    const prefix = field(hdr, 257, 263).startsWith("ustar") ? field(hdr, 345, 500) : "";
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${field(hdr, 0, 100)}` : field(hdr, 0, 100));
    const mtime = (Number(pax.mtime) || num(hdr, 136, 148)) * 1000;
    longName = null; pax = {};
    if (type === "5") { const p = safePath(name); if (p.length && !JUNK(p)) await w.folder(p); }
    else if (type === "0" || type === "7") { w.count(size); await w.file(name, tar.slice(start, start + size), mtime); }
    // links, devices etc. are skipped
  }
}

// ---------- copying ----------
/** Copies files/folders into `destId`. Each copy gets new keys (it's encrypted again, not just duplicated). */
export async function copyItems(drive: Drive, items: Item[], destId: string | null, destNames: string[], onStatus: (t: string) => void = () => {}, signal?: AbortSignal) {
  const taken = [...destNames];
  let n = 0;
  const copyOne = async (it: Item, into: string | null, names: string[]) => {
    checkAbort(signal);
    if (it.broken) return;
    const name = uniqueName(names, it.meta.name);
    names.push(name);
    if (it.type === "folder") {
      const id = await drive.createFolder(into, name);
      const kids: string[] = [];
      for (const child of await drive.list(it.id)) await copyOne(child, id, kids);
    } else {
      await drive.refresh(it);
      const parts = await fetchFile(it, chunkUrl(it.id));
      await drive.upload(into, new File(parts as BlobPart[], name, { type: it.meta.mime || mimeFor(name), lastModified: it.meta.mtime ?? Date.now() }), undefined, signal);
      onStatus(`${++n} file${n === 1 ? "" : "s"} copied`);
    }
  };
  for (const it of items) await copyOne(it, destId, taken);
  return n;
}

// ---------- uploading folders ----------
export interface DroppedFile { path: string; file: File }

/** Reads files (and folders, recursively) from a drag-and-drop. */
export async function filesFromDrop(dt: DataTransfer): Promise<{ files: DroppedFile[]; dirs: string[] }> {
  const files: DroppedFile[] = [], dirs: string[] = [];
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean) as FileSystemEntry[];
  if (!entries.length) return { files: [...dt.files].map((f) => ({ path: f.name, file: f })), dirs };
  const visit = async (e: FileSystemEntry, prefix: string): Promise<void> => {
    if (e.isFile) {
      const f = await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej));
      files.push({ path: prefix + e.name, file: f });
    } else if (e.isDirectory) {
      dirs.push(prefix + e.name);
      const reader = (e as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const c of batch) await visit(c, prefix + e.name + "/");
      }
    }
  };
  for (const e of entries) await visit(e, "");
  return { files, dirs };
}

/** Uploads files with relative paths ("Photos/2024/a.jpg"), creating the folders. */
export async function uploadTree(drive: Drive, parentId: string | null, files: DroppedFile[], dirs: string[], perFile: (f: DroppedFile) => { progress: Progress; done: () => void; fail: (m: string) => void; signal: AbortSignal }, maxFileBytes: number) {
  const w = new TreeWriter(drive, parentId, { maxBytes: Infinity, maxFileBytes: 0 });
  for (const d of dirs) { const p = safePath(d); if (p.length) await w.folder(p); }
  let failed = 0;
  for (const f of files) {
    const parts = safePath(f.path);
    if (!parts.length || JUNK(parts)) continue;
    const job = perFile(f);
    try {
      if (maxFileBytes > 0 && f.file.size > maxFileBytes) throw new Error("Larger than the maximum file size");
      const name = parts.pop()!;
      const folder = await w.folder(parts);
      await drive.upload(folder, name === f.file.name ? f.file : new File([f.file], name, { type: f.file.type, lastModified: f.file.lastModified }), job.progress, job.signal);
      job.done();
    } catch (e: any) {
      failed++;
      job.fail(e.name === "AbortError" ? "Cancelled" : e.message);
    }
  }
  return failed;
}
