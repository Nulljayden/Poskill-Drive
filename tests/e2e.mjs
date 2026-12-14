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
process.on("unhandledRejection", async (e) => { console.error(e); for (const c of browser.contexts()) for (const p of c.pages()) { try { console.error("--- page text:", (await p.textContent("body")).slice(0, 1500)); } catch {} } console.error("errors:", errors); process.exit(1); });
process.on("uncaughtException", async (e) => { console.error(e); for (const c of browser.contexts()) for (const p of c.pages()) { try { console.error("--- page:", p.url(), (await p.textContent("body")).slice(0, 1500)); } catch {} } console.error("errors:", errors); process.exit(1); });
const errors = [];
async function newUser(name, opts = {}) {
  const ctx = await browser.newContext({ acceptDownloads: true, ...opts });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  if (process.env.DEBUG) page.on("console", (m) => console.error(`[${name}] ${m.text()}`));
  page.on("console", (m) => { if (m.type() === "error" && !/40[1349]|410|413/.test(m.text())) errors.push(`${name}: ${m.text()}`); });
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
  page.__lastUpload = name;
  await page.locator("input.upload-files").setInputFiles({ name, mimeType, buffer });
  await page.waitForSelector(`.files .file-name:text-is("${name}")`, { timeout: 60000 });
}

async function newFolder(page, name) {
  await page.click('.toolbar button:has-text("New"), .empty-big button:has-text("New")');
  await page.click('.sheet-btn:has-text("Folder")');
  await page.fill(".dialog input", name);
  await page.click(".dialog button[type=submit]");
  await page.waitForSelector(`.files .file-name:text-is("${name}")`);
}

async function openFolder(page, name) {
  await page.click(`.files .file-name:text-is("${name}")`);
  await page.waitForSelector(`.crumb.current:text-is("${name}")`);
  await page.waitForSelector(".files, .empty-big");
}
async function crumb(page, name) {
  await page.click(`.crumb:text-is("${name}")`);
  await page.waitForSelector(`.crumb.current:text-is("${name}")`);
  await page.waitForSelector(".files, .empty-big");
}

async function editorSave(page) {
  await page.keyboard.press("Control+s");
  await page.waitForSelector('.toast:text-is("Saved")');
  await page.waitForSelector('.toast:text-is("Saved")', { state: "detached", timeout: 10000 }).catch(() => {});
}

async function action(page, name, label) {
  const closeActivity = page.locator('[aria-label="Close activity"]');
  if (await closeActivity.count()) await closeActivity.click();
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

await newFolder(alice.page, "Secret Plans");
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

await alice.page.click('.file-name:text-is("notes-topsecret.txt")'); // text files open in the editor
await alice.page.waitForSelector(".editor-text");
assert.match(await alice.page.inputValue(".editor-text"), /<script>alert\(1\)<\/script>/); // shown as text, not executed
await shot(alice.page, "03-editor.png");
await alice.page.click('[aria-label="Close editor"]');
console.log("✓ text file opens safely in the editor");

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
// Find Bob by typing part of his name.
await alice.page.fill('.dialog input[type=search]', "Bo");
await alice.page.click('.dialog .results button[data-email="bob@example.com"]');
await alice.page.waitForSelector(".dialog .fp");
const fpSeen = (await alice.page.textContent(".dialog .fp")).trim();
await shot(alice.page, "04-share.png");
await alice.page.click('.dialog button:has-text("Share with")');
await alice.page.waitForSelector('.dialog .people :text("bob@example.com")');
// Carol has never signed in: the share waits for her, with Write + Delete.
await alice.page.fill('.dialog input[type=search]', "carol@example.com");
await alice.page.click('.dialog .results button:has-text("Invite carol@example.com")');
await alice.page.check('.dialog .verify input[data-perm=write]');
await alice.page.check('.dialog .verify input[data-perm=delete]');
await alice.page.click('.dialog button:has-text("Share with")');
await alice.page.waitForSelector('.dialog .people li:has-text("carol@example.com") :text("Waiting for them to sign in")');
console.log("✓ found bob by name; invited carol before she ever signed in");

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
assert.equal(await bob.page.locator("text=Upload").count(), 0, "read-only recipient must not be able to upload into a shared folder");
const bobWrite = await bob.page.evaluate(async (fid) => (await fetch("/api/folders", { method: "POST", headers: { "X-Requested-With": "poskill", "Content-Type": "application/json" },
  body: JSON.stringify({ id: crypto.randomUUID(), parentId: fid, encMeta: "AAAA", wrappedKey: "AAAA" }) })).status, folderId);
assert.equal(bobWrite, 403, "read-only recipient must be refused by the server too");
console.log("✓ bob opened the shared folder and downloaded the file; read-only is enforced");

// ---------- Carol signs in later; her waiting share completes ----------
const carol = await newUser("carol");
await signIn(carol.page, "carol");
await setup(carol.page);
await alice.page.click('.crumb:text-is("My Drive")');
await action(alice.page, "Secret Plans", "Share"); // opening this finishes waiting shares
await alice.page.waitForFunction(() => {
  const li = [...document.querySelectorAll(".dialog .people li")].find((l) => l.textContent.includes("carol@example.com"));
  return li && !li.textContent.includes("Waiting");
});
await alice.page.keyboard.press("Escape");
await carol.page.click(".nav-item:has-text(\"Shared\")");
await carol.page.waitForSelector('.file-name:text-is("Secret Plans")');
await carol.page.click('.file-name:text-is("Secret Plans")');
await carol.page.waitForSelector("text=You can: Read, Write, Delete.");
await upload(carol.page, "from-carol.txt", Buffer.from("hello from carol"), "text/plain");
await carol.page.click('[aria-label="Actions for from-carol.txt"]');
assert.equal(await carol.page.locator('.sheet-btn:has-text("Share")').count(), 0, "no admin permission → no Share button");
await carol.page.keyboard.press("Escape");
await alice.page.click('.file-name:text-is("Secret Plans")');
await alice.page.waitForSelector('.file-name:text-is("from-carol.txt")');
const fromCarol = await downloadVia(alice.page, () => action(alice.page, "from-carol.txt", "Download"));
assert.equal(fromCarol.toString(), "hello from carol");
const aliceUsed = await alice.page.evaluate(async () => (await (await fetch("/api/me")).json()).usedBytes);
assert.ok(aliceUsed > big.length, "files added to a shared folder count against the folder owner's storage");
await action(carol.page, "from-carol.txt", "Delete");
await carol.page.click('.dialog button:has-text("Delete")');
await carol.page.waitForSelector('.files .file-name:text-is("from-carol.txt")', { state: "detached" });
console.log("✓ carol's waiting share completed after she signed in; she can upload and delete, not share");

// Alice upgrades Bob to Write.
await alice.page.click('.crumb:text-is("My Drive")');
await action(alice.page, "Secret Plans", "Share");
await alice.page.check('.dialog .people li:has-text("bob@example.com") input[data-perm=write]');
await alice.page.waitForSelector("text=Updated Bob");
await alice.page.keyboard.press("Escape");
await bob.page.click(".nav-item:has-text(\"Shared\")");
await bob.page.click('.file-name:text-is("Secret Plans")');
await bob.page.waitForSelector('button:has-text("Upload")');
console.log("✓ changing bob's permission to Write lets him upload");

// ---------- Editing in the browser ----------
await alice.page.click('.file-name:text-is("Secret Plans")');
await action(alice.page, "notes-topsecret.txt", "Edit");
await alice.page.waitForSelector(".editor-text");
await alice.page.fill(".editor-text", "launch codes: 9999\nedited in the browser\n");
assert.equal(await alice.page.textContent(".editor-status"), "Unsaved changes");
await editorSave(alice.page);
await alice.page.click('[aria-label="Close editor"]');
await bob.page.reload(); // bob re-unlocks and opens the shared copy
await bob.page.waitForSelector("text=Unlock your drive");
await bob.page.fill("input[type=password]", PASS);
await bob.page.click("button[type=submit]");
await bob.page.waitForSelector('.file-name:text-is("blueprint-confidential.bin")');
const bobSees = await downloadVia(bob.page, () => action(bob.page, "notes-topsecret.txt", "Download"));
assert.equal(bobSees.toString(), "launch codes: 9999\nedited in the browser\n");
console.log("✓ edited a text file in the browser; the person it's shared with gets the new version");

// Both open it; alice saves first, bob's save is stopped and he chooses to overwrite.
await action(bob.page, "notes-topsecret.txt", "Edit");
await bob.page.waitForSelector(".editor-text");
await action(alice.page, "notes-topsecret.txt", "Edit");
await alice.page.waitForSelector(".editor-text");
await alice.page.fill(".editor-text", "launch codes: alice\n");
await editorSave(alice.page);
await alice.page.click('[aria-label="Close editor"]');
await bob.page.fill(".editor-text", "launch codes: bob\n");
await bob.page.keyboard.press("Control+s");
await bob.page.waitForSelector("text=Someone else changed this file");
await shot(bob.page, "09-conflict.png");
await bob.page.click('.dialog button:has-text("Overwrite theirs")');
await bob.page.waitForSelector('.toast:text-is("Saved")');
await bob.page.click('[aria-label="Close editor"]');
const afterConflict = await downloadVia(alice.page, () => action(alice.page, "notes-topsecret.txt", "Download"));
assert.equal(afterConflict.toString(), "launch codes: bob\n");
console.log("✓ editing conflict detected; overwrite works");

// ---------- Everyday file tools ----------
await crumb(alice.page, "My Drive");
await newFolder(alice.page, "Workbench");
await openFolder(alice.page, "Workbench");
const fa = randomBytes(300 * 1024), fb = Buffer.from("hello ".repeat(20000));
await upload(alice.page, "a.bin", fa);
await upload(alice.page, "b.txt", fb, "text/plain");
await alice.page.click('.toolbar button:has-text("New")');
await alice.page.click('.sheet-btn:has-text("Text file")');
await alice.page.fill(".dialog input", "todo.md");
await alice.page.click(".dialog button[type=submit]");
await alice.page.waitForSelector(".editor-text");
await alice.page.fill(".editor-text", "- [ ] buy milk\n");
await editorSave(alice.page);
await shot(alice.page, "10-editor.png");
await alice.page.click('[aria-label="Close editor"]');
await alice.page.waitForSelector('.files .file-name:text-is("todo.md")');
console.log("✓ created a new text file and wrote in it");

const { unzipSync } = require("fflate");
await alice.page.check(".select-all input");
await alice.page.waitForSelector('.selbar :text("3 selected")');
await shot(alice.page, "11-selection.png");
await alice.page.click('.selbar button:has-text("Compress")');
await alice.page.fill(".dialog input", "bundle.zip");
await alice.page.click(".dialog button[type=submit]");
await alice.page.waitForSelector('.files .file-name:text-is("bundle.zip")', { timeout: 60000 });
const zipBuf = await downloadVia(alice.page, () => action(alice.page, "bundle.zip", "Download"));
const z = unzipSync(new Uint8Array(zipBuf));
assert.equal(sha(z["a.bin"]), sha(fa));
assert.equal(Buffer.from(z["b.txt"]).toString(), fb.toString());
assert.equal(Buffer.from(z["todo.md"]).toString(), "- [ ] buy milk\n");
console.log("✓ compressed selected files into a zip that opens with standard tools");

await action(alice.page, "bundle.zip", "Extract here");
await alice.page.waitForSelector('.files .file-name:text-is("bundle")', { timeout: 60000 });
await openFolder(alice.page, "bundle");
await alice.page.waitForSelector('.files .file-name:text-is("todo.md")');
const fromZip = await downloadVia(alice.page, () => action(alice.page, "a.bin", "Download"));
assert.equal(sha(fromZip), sha(fa));
console.log("✓ extracted the zip into a folder");

// A .tar.gz made by the standard tar tool, and a whole folder uploaded at once.
const { execSync } = await import("node:child_process");
const { mkdtempSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const tdir = mkdtempSync(join(tmpdir(), "poskill-e2e-"));
mkdirSync(join(tdir, "proj", "src", "deep"), { recursive: true });
writeFileSync(join(tdir, "proj", "src", "main.py"), "print('hi')\n");
writeFileSync(join(tdir, "proj", "src", "deep", "x.json"), '{"ok": true}\n');
writeFileSync(join(tdir, "proj", "README.md"), "# Project\n");
execSync("tar czf code.tar.gz proj", { cwd: tdir });
await crumb(alice.page, "Workbench");
await upload(alice.page, "code.tar.gz", readFileSync(join(tdir, "code.tar.gz")), "application/gzip");
await action(alice.page, "code.tar.gz", "Extract here");
await alice.page.waitForSelector('.files .file-name:text-is("code")', { timeout: 60000 });
await openFolder(alice.page, "code");
await openFolder(alice.page, "proj");
await openFolder(alice.page, "src");
const mainPy = await downloadVia(alice.page, () => action(alice.page, "main.py", "Download"));
assert.equal(mainPy.toString(), "print('hi')\n");
console.log("✓ extracted a .tar.gz with nested folders");

await crumb(alice.page, "Workbench");
await alice.page.locator("input.upload-folder").setInputFiles(join(tdir, "proj"));
await alice.page.waitForSelector('.files .file-name:text-is("proj")', { timeout: 60000 });
await openFolder(alice.page, "proj");
await openFolder(alice.page, "src");
await alice.page.waitForSelector('.files .file-name:text-is("deep")');
await crumb(alice.page, "Workbench");
const projZip = unzipSync(new Uint8Array(await downloadVia(alice.page, () => action(alice.page, "proj", "Download as zip"))));
assert.equal(Buffer.from(projZip["proj/src/deep/x.json"]).toString(), '{"ok": true}\n');
console.log("✓ uploaded a whole folder, and downloaded a folder as a zip");

await action(alice.page, "b.txt", "Make a copy");
await alice.page.waitForSelector('.files .file-name:text-is("b (2).txt")', { timeout: 60000 });
await alice.page.check('.file:has(.file-name:text-is("a.bin")) input.select');
await alice.page.click('.selbar button:has-text("Copy to")');
await alice.page.click('.dialog .file-name:text-is("proj")');
await alice.page.click('.dialog button:text-is("Copy here")');
await alice.page.waitForSelector('.uploads :text("Copied (1 file)")', { timeout: 60000 });
await alice.page.check('.file:has(.file-name:text-is("todo.md")) input.select');
await alice.page.check('.file:has(.file-name:text-is("b (2).txt")) input.select');
await alice.page.click('.selbar button:has-text("Move to")');
await alice.page.click('.dialog .file-name:text-is("code")');
await alice.page.click('.dialog button:text-is("Move here")');
await alice.page.waitForSelector('.toast:has-text("Moved 2 items")');
await alice.page.waitForSelector('.files .file-name:text-is("todo.md")', { state: "detached" });
await alice.page.check('.file:has(.file-name:text-is("a.bin")) input.select');
await alice.page.check('.file:has(.file-name:text-is("b.txt")) input.select');
await alice.page.click('.selbar button:has-text("Delete")');
await alice.page.click('.dialog button:text-is("Delete")');
await alice.page.waitForSelector('.files .file-name:text-is("b.txt")', { state: "detached" });
await alice.page.fill(".list-head .filter", "bund");
assert.equal(await alice.page.locator(".files .file-name").count(), 2); // bundle.zip and the bundle folder
await alice.page.fill(".list-head .filter", "");
await openFolder(alice.page, "proj");
const copied = await downloadVia(alice.page, () => action(alice.page, "a.bin", "Download"));
assert.equal(sha(copied), sha(fa));
await crumb(alice.page, "Workbench");
await openFolder(alice.page, "code");
await alice.page.waitForSelector('.files .file-name:text-is("b (2).txt")');
console.log("✓ copy, make a copy, move several, delete several, and filter all work");
await alice.page.click('.crumb:text-is("My Drive")');

// ---------- Moving and copying between your drive and shared folders ----------
const usedOf = (page) => page.evaluate(async () => (await (await fetch("/api/me")).json()).usedBytes);
await carol.page.click(".nav-item:has-text(\"My Drive\")");
await carol.page.waitForSelector('.crumb.current:text-is("My Drive")');
await upload(carol.page, "carol-own.txt", Buffer.from("carol's own notes\n"), "text/plain");
const carolBefore = await usedOf(carol.page), aliceBefore = await usedOf(alice.page);
await action(carol.page, "carol-own.txt", "Move to");
await carol.page.click('.dialog button:has-text("Shared with me")');
await carol.page.click('.dialog .file-name:text-is("Secret Plans")');
await carol.page.click('.dialog button:text-is("Move here")');
await carol.page.waitForSelector("text=Move into adminalice@example.com's folder?");
await shot(carol.page, "12-move-to-share.png");
await carol.page.click('.dialog button:text-is("Move")');
await carol.page.waitForSelector('.toast:has-text("Moved 1 item")');
await carol.page.waitForSelector('.files .file-name:text-is("carol-own.txt")', { state: "detached" });
await crumb(alice.page, "My Drive");
await openFolder(alice.page, "Secret Plans");
const movedIn = await downloadVia(alice.page, () => action(alice.page, "carol-own.txt", "Download"));
assert.equal(movedIn.toString(), "carol's own notes\n");
assert.ok((await usedOf(carol.page)) < carolBefore, "storage moves away from carol");
assert.ok((await usedOf(alice.page)) > aliceBefore, "…and onto the folder owner");
console.log("✓ moved a file from my drive into a folder shared with me (it now uses the owner's storage)");

await carol.page.click(".nav-item:has-text(\"Shared\")");
await carol.page.waitForSelector('.crumb.current:text-is("Shared with me")');
await openFolder(carol.page, "Secret Plans");
await action(carol.page, "carol-own.txt", "Move to");
await carol.page.click('.dialog button:has-text("My Drive")');
await carol.page.click('.dialog button:text-is("Move here")');
await carol.page.waitForSelector("text=Move into your drive?");
await carol.page.click('.dialog button:text-is("Move")');
await carol.page.waitForSelector('.toast:has-text("Moved 1 item")');
await carol.page.click(".nav-item:has-text(\"My Drive\")");
await carol.page.waitForSelector('.files .file-name:text-is("carol-own.txt")');
assert.equal(await usedOf(carol.page), carolBefore);
console.log("✓ moved it back from the shared folder into my drive");

await action(carol.page, "carol-own.txt", "Copy to");
await carol.page.click('.dialog button:has-text("Shared with me")');
await carol.page.click('.dialog .file-name:text-is("Secret Plans")');
await carol.page.click('.dialog button:text-is("Copy here")');
await carol.page.waitForSelector('.uploads :text("Copied (1 file)")', { timeout: 60000 });
await crumb(alice.page, "My Drive");
await openFolder(alice.page, "Secret Plans");
await alice.page.waitForSelector('.files .file-name:text-is("carol-own.txt")');
console.log("✓ copied a file from my drive into a shared folder");

// Bob has Write but not Delete on Secret Plans: he may not take things out of it.
await bob.page.click(".nav-item:has-text(\"Shared\")");
await bob.page.waitForSelector('.crumb.current:text-is("Shared with me")');
await openFolder(bob.page, "Secret Plans");
await action(bob.page, "carol-own.txt", "Move to");
await bob.page.click('.dialog button:has-text("My Drive")');
await bob.page.click('.dialog button:text-is("Move here")');
await bob.page.click('.dialog button:text-is("Move")');
await bob.page.waitForSelector('.toast:has-text("needs Write and Delete permission")');
console.log("✓ someone without Delete permission can't move things out of a shared folder");
await crumb(alice.page, "My Drive");

// ---------- Group share through the SSO directory (mock Authentik) ----------
const http = await import("node:http");
const dirUsers = [{ pk: 1, name: "Bob", email: "bob@example.com" }, { pk: 2, name: "Carol", email: "carol@example.com" }, { pk: 3, name: "Dana Never", email: "dana@example.com" }];
const mockDir = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (req.headers.authorization !== "Bearer test-token") return res.writeHead(403).end();
  const q = (u.searchParams.get("search") ?? "").toLowerCase();
  let body;
  if (u.pathname === "/api/v3/core/users/") body = { pagination: { next: 0 }, results: u.searchParams.get("groups_by_pk") === "eng" ? dirUsers.slice(0, 2) : dirUsers.filter((x) => x.name.toLowerCase().includes(q)) };
  else if (u.pathname === "/api/v3/core/groups/") body = { results: "engineering".includes(q) ? [{ pk: "eng", name: "Engineering", users: [1, 2] }] : [] };
  else return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
}).listen(9101);
await alice.page.click("text=Admin");
await alice.page.selectOption('section:has(h2:text-is("SSO directory")) select', "authentik");
await alice.page.fill('section:has(h2:text-is("SSO directory")) input[type=url]', "http://localhost:9101");
await alice.page.fill('section:has(h2:text-is("SSO directory")) input[type=password]', "test-token");
await alice.page.click('section:has(h2:text-is("SSO directory")) button:has-text("Test & save")');
await alice.page.waitForSelector("text=Connected. A test search found");
if (SHOTS) await alice.page.screenshot({ path: join(SHOTS, "07b-admin-full.png"), fullPage: true });
await alice.page.click("text=My Drive");
await newFolder(alice.page, "Team");
await action(alice.page, "Team", "Share");
await alice.page.fill('.dialog input[type=search]', "dana");
await alice.page.waitForSelector('.dialog .results :text("hasn\'t set up Poskill Drive yet")'); // found in SSO though never signed in
await alice.page.fill('.dialog input[type=search]', "engin");
await alice.page.click('.dialog .results button:has-text("Engineering")');
await alice.page.click('.dialog button:has-text("Share with Engineering")');
await alice.page.waitForSelector('.dialog :text("2 members · 2 with access so far")');
await shot(alice.page, "04b-share-lists.png");
await alice.page.keyboard.press("Escape");
await bob.page.click(".nav-item:has-text(\"Shared\")");
await bob.page.waitForSelector('.file-name:text-is("Team")');
mockDir.close();
console.log("✓ SSO directory: found someone who never signed in; shared with a group, members got access");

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
await bob.page.locator("input.upload-files").setInputFiles({ name: "too-big.bin", mimeType: "application/octet-stream", buffer: randomBytes(2 * 1024 * 1024) });
await bob.page.waitForSelector("text=Not enough space left in your storage quota.");
console.log("✓ per-user quota enforced");

// ---------- Revoke share ----------
await alice.page.click("text=My Drive");
await action(alice.page, "Secret Plans", "Share");
await alice.page.click('.dialog .people li:has-text("bob@example.com") button:has-text("Remove")');
await alice.page.waitForSelector('.dialog .people li:has-text("bob@example.com")', { state: "detached" });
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
await newFolder(alice.page, "Archive");
await alice.page.click('.file-name:text-is("Secret Plans")');
await action(alice.page, "notes-topsecret.txt", "Move");
await alice.page.click('.dialog .crumbs button:text-is("My Drive")');
await alice.page.click('.dialog .file-name:text-is("Archive")');
await alice.page.click('.dialog button:text-is("Move here")');
await alice.page.waitForSelector(".toast:has-text('Moved')");
await alice.page.goto(BASE + "/#/");
await alice.page.click('.file-name:text-is("Archive")');
await alice.page.click('.file-name:text-is("notes-topsecret.txt")');
await alice.page.waitForSelector(".editor-text");
assert.match(await alice.page.inputValue(".editor-text"), /launch codes/);
await alice.page.click('[aria-label="Close editor"]');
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
