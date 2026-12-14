import Database from "better-sqlite3";
import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";

checkDataDir(config.dataDir);
export const db = new Database(join(config.dataDir, "drive.db"));

/** Fails with a plain-English explanation if the data folder can't be written (the usual install problem). */
function checkDataDir(dir: string) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    accessSync(dir, constants.W_OK | constants.R_OK);
    return;
  } catch (e: any) {
    let owner = "unknown";
    try { const st = statSync(dir); owner = `${st.uid}:${st.gid}`; } catch { /* missing */ }
    const uid = process.getuid?.() ?? "?", gid = process.getgid?.() ?? "?";
    console.error(`
================================================================
  POSKILL DRIVE CAN'T WRITE TO ITS DATA FOLDER

  Folder inside the container: ${dir}
  The app runs as user:group   ${uid}:${gid}
  The folder is owned by       ${owner}
  Error: ${e.code ?? e.message}

  Fix: make the folder you mounted at ${dir} owned by ${uid}:${gid}.
  TrueNAS: Datasets -> select the dataset -> Permissions -> Edit ->
           User "apps", Group "apps", tick "Apply User"/"Apply Group" -> Save.
           Also check the path in the YAML matches the dataset exactly
           (e.g. /mnt/<your-pool>/...); a wrong path creates an empty
           folder owned by root.
================================================================
`);
    process.exit(1);
  }
}
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("secure_delete = ON");

// NOTE: the server never stores plaintext file names, folder names, file contents or keys.
// Columns prefixed enc_/wrapped_ hold ciphertext produced in the user's browser.
const migrations: string[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    oidc_issuer TEXT NOT NULL,
    oidc_sub TEXT NOT NULL,
    email TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    is_admin INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    quota_bytes INTEGER,             -- NULL = use the global default
    used_bytes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_login_at INTEGER,
    UNIQUE (oidc_issuer, oidc_sub)
  );
  CREATE INDEX users_email ON users(email);

  -- Encrypted key material. Only the browser can open it, using the user's vault passphrase or recovery key.
  CREATE TABLE user_keys (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    public_key TEXT NOT NULL,           -- ECDH P-256 SPKI, base64 (public on purpose: used to share with this user)
    enc_private_key TEXT NOT NULL,      -- private key encrypted with the master key
    kdf TEXT NOT NULL,                  -- JSON: argon2id salt + cost parameters
    wrapped_mk_pass TEXT NOT NULL,      -- master key encrypted with the passphrase-derived key
    wrapped_mk_recovery TEXT NOT NULL,  -- master key encrypted with the recovery key
    key_proof_hash TEXT NOT NULL,       -- SHA-256 of a value only someone holding the master key can compute
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,           -- SHA-256 of the cookie value; the raw value is never stored
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE oidc_states (
    state TEXT PRIMARY KEY,
    code_verifier TEXT NOT NULL,
    nonce TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,  -- NULL = top level of the owner's drive
    type TEXT NOT NULL CHECK (type IN ('file','folder')),
    enc_meta TEXT NOT NULL,             -- encrypted JSON {name, mime, size, ...}
    wrapped_key TEXT NOT NULL,          -- node key encrypted with the parent folder key (or master key at top level)
    size_bytes INTEGER NOT NULL DEFAULT 0,   -- ciphertext size, for quotas
    chunk_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('uploading','ready')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX nodes_parent ON nodes(owner_id, parent_id);

  CREATE TABLE shares (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    wrapped_key TEXT NOT NULL,          -- node key encrypted to the recipient's public key
    created_at INTEGER NOT NULL,
    UNIQUE (node_id, recipient_id)
  );
  CREATE INDEX shares_recipient ON shares(recipient_id);

  CREATE TABLE links (
    id TEXT PRIMARY KEY,                -- random, appears in the URL path
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    wrapped_key TEXT NOT NULL,          -- node key encrypted with a key derived from the URL #fragment (+ password)
    auth_hash TEXT NOT NULL,            -- SHA-256 of a proof derived from the same secret
    pw_salt TEXT,                       -- set when the link also needs a password
    expires_at INTEGER,
    max_downloads INTEGER,
    download_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Who did what, never what the files are. No file names are ever recorded.
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    user_id TEXT,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT ''
  );
  `,
  // v2: per-share permissions, group shares, shares to people who haven't signed in yet
  `
  CREATE TABLE group_shares (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    group_ref TEXT NOT NULL,            -- the group's id in the SSO directory
    group_name TEXT NOT NULL,
    perms INTEGER NOT NULL DEFAULT 1,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    synced_at INTEGER NOT NULL DEFAULT 0,
    UNIQUE (node_id, group_ref)
  );

  CREATE TABLE shares_v2 (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,   -- owner of the shared item
    recipient_id TEXT REFERENCES users(id) ON DELETE CASCADE,        -- NULL until they first sign in
    recipient_email TEXT NOT NULL,
    recipient_name TEXT NOT NULL DEFAULT '',
    wrapped_key TEXT,                   -- NULL until someone holding the key encrypts it to their public key
    perms INTEGER NOT NULL DEFAULT 1,   -- 1 read, 2 write, 4 delete, 8 admin (manage sharing)
    group_share_id TEXT REFERENCES group_shares(id) ON DELETE CASCADE,
    dismissed INTEGER NOT NULL DEFAULT 0,  -- recipient removed a group share from their list
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  INSERT INTO shares_v2 (id, node_id, owner_id, recipient_id, recipient_email, recipient_name, wrapped_key, perms, created_by, created_at)
    SELECT s.id, s.node_id, s.owner_id, s.recipient_id, u.email, u.name, s.wrapped_key, 1, s.owner_id, s.created_at
    FROM shares s JOIN users u ON u.id = s.recipient_id;
  DROP TABLE shares;
  ALTER TABLE shares_v2 RENAME TO shares;
  CREATE UNIQUE INDEX shares_unique ON shares(node_id, recipient_email, COALESCE(group_share_id, ''));
  CREATE INDEX shares_recipient ON shares(recipient_id);
  CREATE INDEX shares_email ON shares(recipient_email);
  CREATE INDEX shares_node ON shares(node_id);

  ALTER TABLE nodes ADD COLUMN created_by TEXT;  -- who uploaded/created it (may be a collaborator)
  ALTER TABLE links ADD COLUMN created_by TEXT;
  `,
  // v3: editing files in place. New contents are uploaded as a "revision" next to the current one and
  // swapped in at the end, so readers never see a half-written file. Old chunk folders are removed a bit later.
  `
  ALTER TABLE nodes ADD COLUMN blob_rev TEXT;   -- which chunk folder holds the current contents (NULL = original)
  CREATE TABLE revisions (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,              -- no foreign key: retired rows must outlive a deleted node until cleaned up
    created_by TEXT,
    status TEXT NOT NULL,               -- 'uploading' or 'retired' (old contents waiting to be deleted)
    size_bytes INTEGER NOT NULL,
    chunk_count INTEGER NOT NULL,
    enc_meta TEXT NOT NULL DEFAULT '',
    old_rev TEXT,                       -- for 'retired': the chunk folder to delete (NULL = original)
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX revisions_node ON revisions(node_id);
  `,
];

db.exec("CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)");
const row = db.prepare("SELECT v FROM schema_version").get() as { v: number } | undefined;
let current = row?.v ?? 0;
if (!row) db.prepare("INSERT INTO schema_version (v) VALUES (0)").run();
for (; current < migrations.length; current++) {
  db.transaction(() => {
    db.exec(migrations[current]);
    db.prepare("UPDATE schema_version SET v = ?").run(current + 1);
  })();
}

export const now = () => Date.now();

export function audit(userId: string | null, action: string, detail = "", ip = "") {
  db.prepare("INSERT INTO audit_log (at, user_id, action, detail, ip) VALUES (?,?,?,?,?)").run(now(), userId, action, detail, ip);
}
