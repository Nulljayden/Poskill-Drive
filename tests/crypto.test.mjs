// Unit tests for the browser encryption library (runs in Node, which has the same WebCrypto API).
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const out = join(mkdtempSync(join(tmpdir(), "poskill-test-")), "crypto.mjs");
await build({ entryPoints: ["client/src/crypto.ts"], bundle: true, format: "esm", platform: "neutral", outfile: out, logLevel: "error", mainFields: ["module", "main"] });
const c = await import(out);
const uid = "11111111-1111-4111-8111-111111111111";
const nid = "22222222-2222-4222-8222-222222222222";

test("vault: create, unlock with passphrase and recovery key, reject wrong ones", async () => {
  const { vault, recoveryKey, payload } = await c.createVault(uid, "a long enough passphrase");
  const keys = { ...payload };
  const v1 = await c.unlockWithPassphrase(uid, keys, "a long enough passphrase");
  assert.deepEqual(v1.master.raw, vault.master.raw);
  const v2 = await c.unlockWithRecovery(uid, keys, recoveryKey.toLowerCase().replace(/-/g, " "));
  assert.deepEqual(v2.master.raw, vault.master.raw);
  await assert.rejects(c.unlockWithPassphrase(uid, keys, "wrong passphrase!!"), /Wrong passphrase/);
  // Key material copied onto another account can't be opened there.
  await assert.rejects(c.unlockWithPassphrase("33333333-3333-4333-8333-333333333333", keys, "a long enough passphrase"));
});

test("recovery key encoding round-trips", () => {
  for (let i = 0; i < 50; i++) {
    const b = c.randomBytes(32);
    assert.deepEqual(c.decodeRecovery(c.encodeRecovery(b)), b);
  }
});

test("file chunks: round trip, and tampering/reordering/truncation is detected", async () => {
  const k = await c.newSymKey();
  const a = await c.encryptChunk(k, nid, 0, 2, new TextEncoder().encode("part one"));
  const b = await c.encryptChunk(k, nid, 1, 2, new TextEncoder().encode("part two"));
  assert.equal(new TextDecoder().decode(await c.decryptChunk(k, nid, 0, 2, a)), "part one");
  await assert.rejects(c.decryptChunk(k, nid, 0, 2, b), "swapped chunk must fail");
  await assert.rejects(c.decryptChunk(k, nid, 0, 1, a), "truncated file must fail");
  await assert.rejects(c.decryptChunk(k, "44444444-4444-4444-8444-444444444444", 0, 2, a), "chunk from another file must fail");
  const flipped = a.slice(); flipped[20] ^= 1;
  await assert.rejects(c.decryptChunk(k, nid, 0, 2, flipped), "modified byte must fail");
});

test("node keys and metadata are bound to their item id", async () => {
  const parent = await c.newSymKey();
  const child = await c.newSymKey();
  const wrapped = await c.wrapKey(parent, child, nid);
  assert.deepEqual((await c.unwrapKey(parent, wrapped, nid)).raw, child.raw);
  await assert.rejects(c.unwrapKey(parent, wrapped, uid));
  const meta = await c.sealMeta(child, nid, { name: "a.txt" });
  assert.equal((await c.openMeta(child, nid, meta)).name, "a.txt");
  await assert.rejects(c.openMeta(child, uid, meta));
});

test("sharing to another user's public key", async () => {
  const bob = await c.createVault(uid, "bob's long passphrase");
  const eve = await c.createVault(uid, "eve's long passphrase");
  const k = await c.newSymKey();
  const blob = await c.shareWrap(bob.vault.publicKey, k, c.shareAad(nid, uid));
  assert.deepEqual((await c.shareUnwrap(bob.vault.privateKey, blob, c.shareAad(nid, uid))).raw, k.raw);
  await assert.rejects(c.shareUnwrap(eve.vault.privateKey, blob, c.shareAad(nid, uid)), "other user can't open it");
  assert.match(await c.fingerprint(bob.vault.publicKey), /^([0-9A-F]{4} ){7}[0-9A-F]{4}$/);
});

test("share links: need the #secret, and the password if set", async () => {
  const k = await c.newSymKey();
  const l = await c.createLink(nid, k, "hunter2hunter2");
  const good = await c.openLink(l.id, l.fragment, "hunter2hunter2", l.payload.pwSalt);
  assert.equal(await c.sha256Hex(good.auth), l.payload.authHash);
  assert.deepEqual((await c.unwrapLinkKey(good.wrap, l.id, nid, l.payload.wrappedKey)).raw, k.raw);
  const badPw = await c.openLink(l.id, l.fragment, "wrong", l.payload.pwSalt);
  assert.notEqual(await c.sha256Hex(badPw.auth), l.payload.authHash);
  await assert.rejects(c.unwrapLinkKey(badPw.wrap, l.id, nid, l.payload.wrappedKey));
});

test("changing passphrase keeps the same master key", async () => {
  const { vault, payload } = await c.createVault(uid, "first long passphrase");
  const ch = await c.changePassphrase(vault, "second long passphrase");
  const keys = { ...payload, kdf: ch.kdf, wrappedMkPass: ch.wrappedMkPass };
  const v = await c.unlockWithPassphrase(uid, keys, "second long passphrase");
  assert.deepEqual(v.master.raw, vault.master.raw);
  assert.equal(ch.keyProof, payload.keyProof);
});
