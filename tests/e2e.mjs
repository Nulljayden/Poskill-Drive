// End-to-end test in a real browser, against a running server + mock SSO provider.
// Usage: start `npm run mock-idp` and the server (see README "Local development"), then: node tests/e2e.mjs
import { createRequire } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const BASE = process.env.BASE ?? "http://localhost:8080";
const DATA = process.env.DATA_DIR;
const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const sha = (b) => createHash("sha256").update(b).digest("hex");
const PASS = "correct horse battery staple";

const browser = await chromium.launch();
const errors = [];
async function newUser(name, opts = {}) {
  const ctx = await browser.newContext({ acceptDownloads: true, ...opts });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error" && !/40[134]|410|413/.test(m.text())) errors.push(`${name}: ${m.text()}`); });
  return { ctx, page };
}
const shot = async (page, file) => SHOTS && page.screenshot({ path: join(SHOTS, file) });

async function idpLogin(page, user) {
  await page.fill("input[name=login]", user);
  await page.fill("input[name=password]", "x");
  await page.click("button[type=submit]");
  await page.waitForURL(`${BASE}/**`);
}

async function signIn(page, user) {
  await page.goto(BASE);
  await page.click("text=Sign in with SSO");
  await page.fill("input[name=login]", user);
  await page.fill("input[name=password]", "x");
  await page.click("button[type=submit]");
  await page.waitForURL(`${BASE}/**`);
}

async function setup(page) {
  await page.waitForSelector("text=Choose a vault passphrase");
  const inputs = page.locator("input[type=password]");
  await inputs.nth(0).fill(PASS);
  await inputs.nth(1).fill(PASS);
  await page.click("text=Create my encrypted drive");
  await page.waitForSelector(".recovery");
  const rk = await page.textContent(".recovery");
  await page.check("input[type=checkbox]");
  await page.click("text=Continue");
  await page.waitForSelector("text=My Drive");
  return rk;
}

async function upload(page, name, buffer, mimeType = "application/octet-stream") {
  await page.locator("input[type=file]").setInputFiles({ name, mimeType, buffer });
  await page.waitForSelector(`.file-name:text-is("${name}")`, { timeout: 60000 });
}

async function action(page, name, label) {
  await page.click(`[aria-label="Actions for ${name}"]`);
  await page.click(`.sheet-btn:has-text("${label}")`);
}

async function downloadVia(page, trigger) {
  const [dl] = await Promise.all([page.waitForEvent("download"), trigger()]);
  return readFileSync(await dl.path());
}

// ---------- First-run setup (no configuration given to the server at all) ----------
const LOG = process.env.SERVER_LOG;
const setupCode = () => [...readFileSync(LOG, "utf8").matchAll(/\b([A-Z2-9]{4}(?:-[A-Z2-9]{4}){4})\b/g)].pop()[1];
const alice = await newUser("alice");
await alice.page.goto(BASE);
await alice.page.waitForSelector("text=Welcome");
await shot(alice.page, "00-setup-sso.png");
const fillSso = async (page, code) => {
  await page.fill('input[placeholder^="XXXX"]', code);
  await page.fill('input[placeholder^="https://auth"]', process.env.OIDC_ISSUER ?? "http://localhost:9000");
  await page.locator("label:has-text('Client ID') input").fill("poskill-dev");
  await page.locator("label:has-text('Client secret') input").fill("dev-secret-not-for-production");
  await page.click("text=Test connection & continue");
};
await fillSso(alice.page, "AAAA-BBBB-CCCC-DDDD-EEEE");
await alice.page.waitForSelector("text=That setup code is not right");
console.log("✓ setup refuses a wrong setup code");
await fillSso(alice.page, setupCode());
await alice.page.waitForSelector("text=Create the admin account");
console.log("✓ setup code accepted, SSO connection tested and saved");

// Someone else who can sign in to the SSO provider must not be able to grab admin now.
const intruder = await newUser("intruder");
await intruder.page.goto(BASE);
await intruder.page.waitForSelector("text=Setup in progress");
await intruder.page.goto(BASE + "/auth/login");
await idpLogin(intruder.page, "mallory");
await intruder.page.waitForSelector("text=Only the person running the setup can sign in");
console.log("✓ another person signing in during setup is refused");

await alice.page.click("text=Sign in with SSO");
await idpLogin(alice.page, "adminalice");
await alice.page.waitForSelector("text=choose the defaults");
await alice.page.locator("label:has-text('Default per-user quota') input").fill("50 MB");
await shot(alice.page, "00-setup-defaults.png");
await alice.page.click("text=Finish setup");
await shot(alice.page, "01-setup.png");
const aliceRecovery = await setup(alice.page);
console.log("✓ admin account created, defaults chosen");
assert.match(aliceRecovery, /^[A-Z2-9]{4}(-[A-Z2-9]{1,4})+$/);
console.log("✓ alice created vault");

await alice.page.click("text=New folder");
await alice.page.fill(".dialog input", "Secret Plans");
await alice.page.click(".dialog button[type=submit]");
await alice.page.click('.file-name:text-is("Secret Plans")');
await alice.page.waitForSelector('.crumb.current:text-is("Secret Plans")');
const big = randomBytes(9 * 1024 * 1024 + 123); // 3 chunks
await upload(alice.page, "blueprint-confidential.bin", big);
await upload(alice.page, "notes-topsecret.txt", Buffer.from("launch codes: 1234\n<script>alert(1)</script>"), "text/plain");
await shot(alice.page, "02-folder.png");
console.log("✓ alice uploaded files");

const got = await downloadVia(alice.page, () => action(alice.page, "blueprint-confidential.bin", "Download"));
assert.equal(sha(got), sha(big), "downloaded file must match");
console.log("✓ alice download matches original (9 MB, 3 encrypted chunks)");

await alice.page.click('.file-name:text-is("notes-topsecret.txt")');
await alice.page.waitForSelector(".text-preview");
assert.match(await alice.page.textContent(".text-preview"), /<script>alert\(1\)<\/script>/); // shown as text, not executed
await shot(alice.page, "03-preview.png");
await alice.page.keyboard.press("Escape");
console.log("✓ text preview renders safely");

const folderUrl = alice.page.url();
const folderId = folderUrl.split("#/f/")[1];

// ---------- Bob ----------
const bob = await newUser("bob");
await signIn(bob.page, "bob");
await setup(bob.page);
console.log("✓ bob created vault");

// Isolation: bob cannot reach alice's folder or chunks, nor admin APIs.
const probe = await bob.page.evaluate(async (fid) => {
  const r1 = await fetch(`/api/nodes?parent=${fid}`);
  const r2 = await fetch(`/api/nodes/${fid}/path`);
  const r3 = await fetch(`/api/admin/users`);
  const r4 = await fetch(`/api/nodes/${fid}`, { method: "DELETE", headers: { "X-Requested-With": "poskill" } });
  return [r1.status, r2.status, r3.status, r4.status];
}, folderId);
assert.deepEqual(probe, [404, 404, 403, 404]);
console.log("✓ bob cannot list, open or delete alice's folder, or use admin APIs", probe);

// CSRF: a request without the custom header is refused.
const csrf = await bob.page.evaluate(async () => (await fetch("/api/folders", { method: "POST", body: "{}" })).status);
assert.equal(csrf, 403);
console.log("✓ CSRF protection rejects requests without the app header");

// ---------- Alice shares the folder with Bob ----------
await alice.page.click('.crumb:text-is("My Drive")');
await action(alice.page, "Secret Plans", "Share");
await alice.page.fill(".dialog input[type=email]", "bob@example.com");
await alice.page.click('.dialog button:text-is("Find")');
await alice.page.waitForSelector(".dialog .fp");
const fpSeen = (await alice.page.textContent(".dialog .fp")).trim();
await shot(alice.page, "04-share.png");
await alice.page.click('.dialog button:has-text("Share with")');
await alice.page.waitForSelector('.dialog .people :text("bob@example.com")');

// Bob's own security code must match what alice saw.
await bob.page.click("text=Settings");
await bob.page.waitForSelector(".fp.big");
assert.equal((await bob.page.textContent(".fp.big")).trim(), fpSeen);
console.log("✓ security code alice saw matches bob's own");

// ---------- Alice creates a password link ----------
await alice.page.fill('.dialog input[placeholder="Optional"]', "linkpass123");
await alice.page.click('.dialog button:has-text("Create link")');
await alice.page.waitForSelector(".dialog input[readonly]");
const linkUrl = await alice.page.inputValue(".dialog input[readonly]");
assert.match(linkUrl, /\/s\/[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{43}$/);
await alice.page.keyboard.press("Escape");
console.log("✓ alice created share link");

await bob.page.click(".nav-item:has-text(\"Shared\")");
await bob.page.waitForSelector('.file-name:text-is("Secret Plans")');
await bob.page.click('.file-name:text-is("Secret Plans")');
await bob.page.waitForSelector('.file-name:text-is("blueprint-confidential.bin")');
await shot(bob.page, "05-bob-shared.png");
const bobGot = await downloadVia(bob.page, () => action(bob.page, "blueprint-confidential.bin", "Download"));
assert.equal(sha(bobGot), sha(big));
assert.equal(await bob.page.locator("text=Upload").count(), 0, "recipient must not be able to upload into a shared folder");
console.log("✓ bob opened the shared folder and downloaded the file");

// ---------- Anonymous visitor uses the link ----------
const anon = await newUser("anon");
await anon.page.goto(linkUrl.replace("#", "#"));
await anon.page.waitForSelector("text=password protected");
await anon.page.fill("input[type=password]", "wrong-password");
await anon.page.click("button[type=submit]");
await anon.page.waitForSelector(".toast.error");
await anon.page.fill("input[type=password]", "linkpass123");
await anon.page.click("button[type=submit]");
await anon.page.waitForSelector('.file-name:text-is("blueprint-confidential.bin")');
await shot(anon.page, "06-public-link.png");
const anonGot = await downloadVia(anon.page, () => anon.page.click('[aria-label="Download blueprint-confidential.bin"]'));
assert.equal(sha(anonGot), sha(big));
console.log("✓ link works with the password, refuses a wrong one");

// Link without the #fragment is useless.
const anon2 = await newUser("anon2");
await anon2.page.goto(linkUrl.split("#")[0]);
await anon2.page.waitForSelector("text=This link is incomplete");
console.log("✓ link without its #key cannot be opened");

// ---------- Admin: limits ----------
await alice.page.click("text=Admin");
await alice.page.waitForSelector("text=Limits & access");
await shot(alice.page, "07-admin.png");
const adminText = await alice.page.textContent("main");
assert.ok(!adminText.includes("blueprint") && !adminText.includes("Secret Plans"), "admin page must not show file names");
console.log("✓ admin page shows no file names");

// Set bob's quota to 1 MB via the API from alice's session, then bob's 2 MB upload must fail.
await alice.page.evaluate(async () => {
  const users = await (await fetch("/api/admin/users")).json();
  const bob = users.find((u) => u.email === "bob@example.com");
  await fetch(`/api/admin/users/${bob.id}`, { method: "PATCH", headers: { "X-Requested-With": "poskill", "Content-Type": "application/json" }, body: JSON.stringify({ quotaBytes: 1024 * 1024 }) });
});
await bob.page.click("text=My Drive");
await bob.page.waitForSelector("text=This folder is empty");
await bob.page.locator("input[type=file]").setInputFiles({ name: "too-big.bin", mimeType: "application/octet-stream", buffer: randomBytes(2 * 1024 * 1024) });
await bob.page.waitForSelector("text=Not enough space left in your storage quota.");
console.log("✓ per-user quota enforced");

// ---------- Revoke share ----------
await alice.page.click("text=My Drive");
await action(alice.page, "Secret Plans", "Share");
await alice.page.click('.dialog .people li:has-text("bob@example.com") button');
await alice.page.waitForSelector('.dialog .people :text("Not shared with anyone.")');
await alice.page.keyboard.press("Escape");
const afterRevoke = await bob.page.evaluate(async (fid) => (await fetch(`/api/nodes?parent=${fid}`)).status, folderId);
assert.equal(afterRevoke, 404);
console.log("✓ revoking the share cuts off bob's access");

// ---------- Lock & unlock again (passphrase) ----------
await alice.page.reload();
await alice.page.waitForSelector("text=Unlock your drive");
await alice.page.fill("input[type=password]", "not my passphrase");
await alice.page.click("button[type=submit]");
await alice.page.waitForSelector("text=Wrong passphrase");
await alice.page.fill("input[type=password]", PASS);
await alice.page.click("button[type=submit]");
await alice.page.waitForSelector('.file-name:text-is("Secret Plans")');
console.log("✓ reload requires the passphrase again; wrong one rejected");

// ---------- Move, rename, delete ----------
await alice.page.click("text=New folder");
await alice.page.fill(".dialog input", "Archive");
await alice.page.click(".dialog button[type=submit]");
await alice.page.waitForSelector('.file-name:text-is("Archive")');
await alice.page.click('.file-name:text-is("Secret Plans")');
await action(alice.page, "notes-topsecret.txt", "Move");
await alice.page.click('.dialog .file-name:text-is("Archive")');
await alice.page.click('.dialog button:text-is("Move here")');
await alice.page.waitForSelector(".toast:has-text('Moved')");
await alice.page.goto(BASE + "/#/");
await alice.page.click('.file-name:text-is("Archive")');
await alice.page.click('.file-name:text-is("notes-topsecret.txt")');
await alice.page.waitForSelector(".text-preview");
assert.match(await alice.page.textContent(".text-preview"), /launch codes/);
await alice.page.keyboard.press("Escape");
console.log("✓ moved file is still readable in its new folder (key re-encrypted)");

await action(alice.page, "notes-topsecret.txt", "Rename");
await alice.page.fill(".dialog input", "renamed.txt");
await alice.page.click(".dialog button[type=submit]");
await alice.page.waitForSelector('.file-name:text-is("renamed.txt")');
console.log("✓ rename works");

const usedBefore = await alice.page.evaluate(async () => (await (await fetch("/api/me")).json()).usedBytes);
await alice.page.click('.crumb:text-is("My Drive")');
await action(alice.page, "Secret Plans", "Delete");
await alice.page.click('.dialog button:text-is("Delete")');
await alice.page.waitForSelector('.file-name:text-is("Secret Plans")', { state: "detached" });
const usedAfter = await alice.page.evaluate(async () => (await (await fetch("/api/me")).json()).usedBytes);
assert.ok(usedAfter < usedBefore - 9 * 1024 * 1024, "deleting frees quota");
const linkAfterDelete = await anon.page.evaluate(async (u) => (await fetch("/api/public/links/" + u.split("/s/")[1].split("#")[0])).status, linkUrl);
assert.equal(linkAfterDelete, 404);
console.log("✓ delete frees quota and kills links to the deleted folder");

// ---------- Mobile layout ----------
const phone = await newUser("phone", { ...require("playwright").devices["iPhone 13"] });
await signIn(phone.page, "adminalice");
await phone.page.waitForSelector("text=Unlock your drive");
await phone.page.fill("input[type=password]", PASS);
await phone.page.check("text=Stay unlocked on this device");
await phone.page.click("button[type=submit]");
await phone.page.waitForSelector('.file-name:text-is("Archive")');
await shot(phone.page, "08-phone.png");
await phone.page.reload();
await phone.page.waitForSelector('.file-name:text-is("Archive")');
console.log("✓ works on a phone-sized screen; 'stay unlocked' skips the passphrase after reload");

// ---------- Server never stored plaintext ----------
if (DATA) {
  const needles = ["Secret Plans", "blueprint-confidential", "notes-topsecret", "launch codes", "linkpass123", PASS];
  const files = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p); } };
  walk(DATA);
  for (const f of files) {
    const content = readFileSync(f);
    for (const n of needles) assert.ok(!content.includes(Buffer.from(n)), `${f} contains plaintext "${n}"`);
    assert.ok(!content.includes(big.subarray(0, 64)), `${f} contains plaintext file content`);
  }
  console.log(`✓ none of ${files.length} files on the server contain names, contents, passwords or passphrases`);
}

await browser.close();
if (errors.length) { console.error("Browser errors:\n" + errors.join("\n")); process.exit(1); }
console.log("\nAll end-to-end checks passed.");
