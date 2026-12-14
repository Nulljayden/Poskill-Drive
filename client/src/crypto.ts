// All encryption happens here, in the user's browser. The server only ever receives ciphertext.
//
// Key hierarchy
//   passphrase --Argon2id--> KEK --AES-GCM--> master key
//   recovery key --HKDF-----------AES-GCM--> master key (same key, second copy)
//   master key --AES-GCM--> ECDH P-256 private key (for receiving shares)
//   master key --AES-GCM--> key of each top-level file/folder
//   folder key --AES-GCM--> key of each item inside it
//   file key   --AES-GCM--> file name/type/size, and every 4 MiB chunk of content
// Every encryption binds "additional authenticated data" (the item id, chunk number, etc.) so the
// server cannot swap, reorder, truncate or replay ciphertext without the browser noticing.
import { argon2id } from "hash-wasm";

export const CHUNK_SIZE = 4 * 1024 * 1024;
export const CHUNK_OVERHEAD = 28;
const subtle = crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

// ---------- encoding ----------
export function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((t, p) => t + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const buf = (u: Uint8Array) => u as unknown as BufferSource;

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const d = new Uint8Array(await subtle.digest("SHA-256", buf(typeof data === "string" ? te.encode(data) : data)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- symmetric primitives ----------
export interface SymKey { raw: Uint8Array; key: CryptoKey }

export async function importSym(raw: Uint8Array): Promise<SymKey> {
  if (raw.length !== 32) throw new Error("bad key length");
  return { raw, key: await subtle.importKey("raw", buf(raw), "AES-GCM", false, ["encrypt", "decrypt"]) };
}
export const newSymKey = () => importSym(randomBytes(32));

export async function seal(key: CryptoKey, data: Uint8Array, aad: string): Promise<Uint8Array> {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: buf(iv), additionalData: buf(te.encode(aad)) }, key, buf(data)));
  return concat(iv, ct);
}
export async function open(key: CryptoKey, sealed: Uint8Array, aad: string): Promise<Uint8Array> {
  if (sealed.length < 28) throw new Error("ciphertext too short");
  return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: buf(sealed.subarray(0, 12)), additionalData: buf(te.encode(aad)) }, key, buf(sealed.subarray(12))));
}

async function hkdf(ikm: Uint8Array, info: string, salt: Uint8Array = new Uint8Array(32)): Promise<Uint8Array> {
  const base = await subtle.importKey("raw", buf(ikm), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: buf(salt), info: buf(te.encode(info)) }, base, 256));
}

export async function wrapKey(parent: SymKey, child: SymKey, nodeId: string) {
  return b64(await seal(parent.key, child.raw, `node-key:${nodeId}`));
}
export async function unwrapKey(parent: SymKey, wrapped: string, nodeId: string) {
  return importSym(await open(parent.key, unb64(wrapped), `node-key:${nodeId}`));
}

export async function sealMeta(key: SymKey, nodeId: string, meta: object) {
  return b64(await seal(key.key, te.encode(JSON.stringify(meta)), `node-meta:${nodeId}`));
}
export async function openMeta<T = any>(key: SymKey, nodeId: string, enc: string): Promise<T> {
  return JSON.parse(td.decode(await open(key.key, unb64(enc), `node-meta:${nodeId}`)));
}

export const chunkCountFor = (size: number) => Math.max(1, Math.ceil(size / CHUNK_SIZE));
export const cipherSizeFor = (size: number) => size + chunkCountFor(size) * CHUNK_OVERHEAD;
// After an edit, chunks are also bound to a random revision id stored in the (encrypted) metadata,
// so chunks from an older version can't be mixed into a newer one.
const chunkAad = (nodeId: string, i: number, count: number, rev?: string) => (rev ? `chunk:${nodeId}:${rev}:${i}:${count}` : `chunk:${nodeId}:${i}:${count}`);
export const encryptChunk = (k: SymKey, nodeId: string, i: number, count: number, plain: Uint8Array, rev?: string) => seal(k.key, plain, chunkAad(nodeId, i, count, rev));
export const decryptChunk = (k: SymKey, nodeId: string, i: number, count: number, sealed: Uint8Array, rev?: string) => open(k.key, sealed, chunkAad(nodeId, i, count, rev));

// ---------- passphrase ----------
export interface KdfParams { alg: "argon2id"; salt: string; m: number; t: number; p: number }
export const DEFAULT_KDF = { m: 65536, t: 3, p: 1 }; // 64 MiB memory, 3 passes

async function argon(password: string, salt: Uint8Array, p: { m: number; t: number; p: number }) {
  return (await argon2id({ password: password.normalize("NFKC"), salt, memorySize: p.m, iterations: p.t, parallelism: p.p, hashLength: 32, outputType: "binary" })) as Uint8Array;
}

// ---------- recovery key: 32 random bytes shown as 52 readable characters ----------
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols, no 0/O/1/I
export function encodeRecovery(bytes: Uint8Array): string {
  let bits = 0, val = 0, out = "";
  for (const b of bytes) {
    val = ((val << 8) | b) & 0xffff; bits += 8;
    while (bits >= 5) { out += ALPHA[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHA[(val << (5 - bits)) & 31];
  return out.match(/.{1,4}/g)!.join("-");
}
export function decodeRecovery(text: string): Uint8Array {
  const clean = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  let bits = 0, val = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const v = ALPHA.indexOf(ch);
    if (v < 0) throw new Error("Recovery key contains invalid characters");
    val = ((val << 5) | v) & 0xffff; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  if (out.length < 32) throw new Error("Recovery key is too short");
  return new Uint8Array(out.slice(0, 32));
}

// ---------- the vault: everything unlocked for the signed-in user ----------
export interface Vault { userId: string; master: SymKey; privateKey: CryptoKey; publicKey: string }
export interface StoredKeys { publicKey: string; encPrivateKey: string; kdf: KdfParams; wrappedMkPass: string; wrappedMkRecovery: string }

const keyProof = async (master: SymKey) => b64(await hkdf(master.raw, "poskill key-proof"));
const recoveryWrapKey = async (rk: Uint8Array) => importSym(await hkdf(rk, "poskill recovery"));

async function passphraseWrap(userId: string, master: SymKey, passphrase: string) {
  const salt = randomBytes(16);
  const kek = await importSym(await argon(passphrase, salt, DEFAULT_KDF));
  const kdf: KdfParams = { alg: "argon2id", salt: b64(salt), ...DEFAULT_KDF };
  return { kdf, wrappedMkPass: b64(await seal(kek.key, master.raw, `mk-pass:${userId}`)) };
}

async function recoveryWrap(userId: string, master: SymKey) {
  const rk = randomBytes(32);
  const k = await recoveryWrapKey(rk);
  return { recoveryKey: encodeRecovery(rk), wrappedMkRecovery: b64(await seal(k.key, master.raw, `mk-recovery:${userId}`)) };
}

export async function createVault(userId: string, passphrase: string) {
  const master = await newSymKey();
  const pair = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await subtle.exportKey("pkcs8", pair.privateKey));
  const publicKey = b64(new Uint8Array(await subtle.exportKey("spki", pair.publicKey)));
  const encPrivateKey = b64(await seal(master.key, pkcs8, `private-key:${userId}`));
  pkcs8.fill(0);
  const pw = await passphraseWrap(userId, master, passphrase);
  const rec = await recoveryWrap(userId, master);
  const vault = await finishUnlock(userId, master, { publicKey, encPrivateKey } as StoredKeys);
  return {
    vault,
    recoveryKey: rec.recoveryKey,
    payload: { publicKey, encPrivateKey, kdf: pw.kdf, wrappedMkPass: pw.wrappedMkPass, wrappedMkRecovery: rec.wrappedMkRecovery, keyProof: await keyProof(master) },
  };
}

async function finishUnlock(userId: string, master: SymKey, keys: StoredKeys): Promise<Vault> {
  const pkcs8 = await open(master.key, unb64(keys.encPrivateKey), `private-key:${userId}`);
  const privateKey = await subtle.importKey("pkcs8", buf(pkcs8), { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  pkcs8.fill(0);
  return { userId, master, privateKey, publicKey: keys.publicKey };
}

export async function unlockWithPassphrase(userId: string, keys: StoredKeys, passphrase: string): Promise<Vault> {
  const kek = await importSym(await argon(passphrase, unb64(keys.kdf.salt), keys.kdf));
  let mk: Uint8Array;
  try {
    mk = await open(kek.key, unb64(keys.wrappedMkPass), `mk-pass:${userId}`);
  } catch {
    throw new Error("Wrong passphrase");
  }
  return finishUnlock(userId, await importSym(mk), keys);
}

export async function unlockWithRecovery(userId: string, keys: StoredKeys, recoveryKey: string): Promise<Vault> {
  const k = await recoveryWrapKey(decodeRecovery(recoveryKey));
  let mk: Uint8Array;
  try {
    mk = await open(k.key, unb64(keys.wrappedMkRecovery), `mk-recovery:${userId}`);
  } catch {
    throw new Error("Wrong recovery key");
  }
  return finishUnlock(userId, await importSym(mk), keys);
}

export async function changePassphrase(v: Vault, passphrase: string) {
  return { ...(await passphraseWrap(v.userId, v.master, passphrase)), keyProof: await keyProof(v.master) };
}
export async function newRecoveryKey(v: Vault) {
  const r = await recoveryWrap(v.userId, v.master);
  return { recoveryKey: r.recoveryKey, payload: { wrappedMkRecovery: r.wrappedMkRecovery, keyProof: await keyProof(v.master) } };
}

// ---------- sharing with another user (ECIES: ephemeral ECDH P-256 + HKDF + AES-GCM) ----------
export async function shareWrap(recipientPublicKey: string, nodeKey: SymKey, aad: string): Promise<string> {
  const pub = await subtle.importKey("spki", buf(unb64(recipientPublicKey)), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const eph = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const ephRaw = new Uint8Array(await subtle.exportKey("raw", eph.publicKey));
  const shared = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: pub }, eph.privateKey, 256));
  const k = await importSym(await hkdf(shared, `poskill share ${aad}`, ephRaw.subarray(0, 32)));
  return b64(concat(ephRaw, await seal(k.key, nodeKey.raw, aad)));
}
export async function shareUnwrap(privateKey: CryptoKey, blob: string, aad: string): Promise<SymKey> {
  const data = unb64(blob);
  const ephRaw = data.subarray(0, 65);
  const pub = await subtle.importKey("raw", buf(ephRaw), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: pub }, privateKey, 256));
  const k = await importSym(await hkdf(shared, `poskill share ${aad}`, ephRaw.subarray(0, 32)));
  return importSym(await open(k.key, data.subarray(65), aad));
}
export const shareAad = (nodeId: string, recipientId: string) => `share:${nodeId}:${recipientId}`;

/** Short code users can compare in person / over the phone to be sure a key really belongs to someone. */
export async function fingerprint(publicKey: string): Promise<string> {
  const hex = await sha256Hex(unb64(publicKey));
  return hex.slice(0, 32).toUpperCase().match(/.{4}/g)!.join(" ");
}

// ---------- share links ----------
// The URL looks like https://drive.example.com/s/<linkId>#<secret>. The part after # never leaves the browser.
async function linkMaterial(linkId: string, secret: Uint8Array, password: string | null, pwSalt: string | null) {
  let ikm = secret;
  if (password && pwSalt) ikm = concat(secret, await argon(password, unb64(pwSalt), DEFAULT_KDF));
  const wrap = await importSym(await hkdf(ikm, `poskill link-wrap ${linkId}`));
  const auth = b64(await hkdf(ikm, `poskill link-auth ${linkId}`));
  return { wrap, auth };
}

export async function createLink(nodeId: string, nodeKey: SymKey, password: string | null) {
  const id = b64(randomBytes(16));
  const secret = randomBytes(32);
  const pwSalt = password ? b64(randomBytes(16)) : null;
  const m = await linkMaterial(id, secret, password, pwSalt);
  return {
    id,
    fragment: b64(secret),
    payload: { id, nodeId, pwSalt, wrappedKey: b64(await seal(m.wrap.key, nodeKey.raw, `link:${id}:${nodeId}`)), authHash: await sha256Hex(m.auth) },
  };
}

export async function openLink(linkId: string, fragment: string, password: string | null, pwSalt: string | null) {
  return linkMaterial(linkId, unb64(fragment), password, pwSalt);
}
export async function unwrapLinkKey(wrap: SymKey, linkId: string, nodeId: string, wrapped: string) {
  return importSym(await open(wrap.key, unb64(wrapped), `link:${linkId}:${nodeId}`));
}

// ---------- optional: stay unlocked on this device ----------
// Stores the master key encrypted under a NON-extractable device key in IndexedDB. The device key's
// bytes can never be read out by any script, so a copied browser profile can't simply be decrypted elsewhere.
const IDB = "poskill-device";
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(IDB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbOp<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const d = await idb();
  return new Promise((res, rej) => {
    const req = fn(d.transaction("kv", mode).objectStore("kv"));
    req.onsuccess = () => res(req.result as T);
    req.onerror = () => rej(req.error);
  });
}
export async function rememberDevice(v: Vault) {
  const dk = await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const sealed = await seal(dk, v.master.raw, `device:${v.userId}`);
  await idbOp("readwrite", (s) => s.put({ userId: v.userId, dk, sealed }, "vault"));
}
export async function unlockFromDevice(userId: string, keys: StoredKeys): Promise<Vault | null> {
  try {
    const rec = await idbOp<any>("readonly", (s) => s.get("vault"));
    if (!rec || rec.userId !== userId) return null;
    const mk = await open(rec.dk, rec.sealed, `device:${userId}`);
    return await finishUnlock(userId, await importSym(mk), keys);
  } catch {
    return null;
  }
}
export async function forgetDevice() {
  try { await idbOp("readwrite", (s) => s.delete("vault")); } catch { /* nothing stored */ }
}
