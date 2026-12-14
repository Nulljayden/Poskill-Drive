# Security model

## The short version
Every file is encrypted in the user's browser with its own random key before upload. File names and
folder names are encrypted too. The keys are themselves encrypted with a key that only exists on the
user's device when they type their vault passphrase. The server stores only ciphertext and cannot
decrypt it — and there is no admin feature, API or database field that would let anyone else read a file.

## What is protected
| Data | Visible to the server / admins? |
|---|---|
| File contents | **No** — AES-256-GCM, 4 MiB chunks |
| File and folder names, types, original sizes | **No** — encrypted metadata |
| Vault passphrase, recovery key, all keys | **No** — never sent to the server |
| Link passwords and link keys | **No** — the key is in the link's `#fragment`, which browsers never send |
| Who is a user (email, name), sign-in times, IP addresses | Yes |
| How many items a user has, encrypted sizes, timestamps, folder nesting (as random IDs) | Yes |
| Who shared something with whom (not what it is) | Yes |

## How it works
```
passphrase ──Argon2id (64 MiB, 3 passes)──► passphrase key ──┐
recovery key (256-bit random) ──HKDF───────► recovery key ───┼─ each encrypts the ─► master key
                                                              ┘
master key ─► ECDH P-256 private key (to receive shares)
master key ─► key of every top-level file/folder
folder key ─► key of every item inside that folder
file key   ─► file metadata + every content chunk
```
- **Integrity**: every ciphertext is authenticated and bound to its context (item ID, chunk number,
  total chunks, user ID). The server cannot swap files, reorder/drop chunks, move keys between items,
  or feed a user someone else's key material without decryption failing loudly.
- **Sharing with a user**: the item key is encrypted to the recipient's public key (ephemeral ECDH +
  HKDF + AES-GCM). Sharing a folder shares everything inside it. Each share carries permissions
  (Read / Write / Delete / Admin), which the server enforces on every request; nobody can grant more
  than they hold. Files a collaborator adds are encrypted under the shared folder's key and belong
  to (and count against) the folder's owner.
- **Editing**: saving a file uploads the new contents next to the old ones and swaps them in one database
  transaction. The file keeps its id and key (so shares and links still work); each version's chunks are
  bound to a random version id stored inside the encrypted metadata, so chunks from different versions
  can't be mixed. The previous version's chunks are deleted about 10 minutes later.
- **Moving between drives**: moving an item into a folder owned by someone else (or out of one into
  your drive) re-encrypts only that item's key under the destination folder's key, hands ownership and
  storage use to the destination owner, and deletes the item's own shares and links, so nobody keeps
  access through the previous owner's choices. Taking something out of a shared folder requires Write
  and Delete permission there; the item at the top of a share can't be taken out by its recipients.
- **Zip, unzip, copy**: done entirely in the browser — files are decrypted locally, processed, and
  encrypted again before upload. Extraction ignores `..` and absolute paths, and stops if an archive
  expands beyond your remaining space.
- **Waiting shares**: sharing with someone who hasn't set up their account stores only their email and
  the permissions. No key exists for them yet. When they have a public key, the browser of the owner
  (or of someone with Admin on the item) encrypts the key to them automatically — after checking the
  security code against the one it saw before, and refusing if it changed.
- **Security codes**: each user has a security code (fingerprint of their public key) in Settings.
  The share dialog shows the recipient's code; comparing it in person or on a call proves the server
  did not substitute its own key. The app also warns if a contact's code changes.
- **Share links**: `https://drive/s/<id>#<secret>`. The secret (and optional password, via Argon2id)
  derives both the decryption key and a separate access proof. The server checks the proof before
  handing out ciphertext, but the proof cannot decrypt anything. Expiry and download limits are enforced
  by the server.
- **Stay unlocked on this device**: the master key is stored encrypted under a *non-extractable*
  WebCrypto key in IndexedDB. Scripts can use it but never read its bytes. Signing out deletes it.

## Server-side hardening
- First-run setup is protected by a one-time 100-bit setup code that is only printed in the server
  logs. Until setup finishes, no one can sign in except the browser that entered the code, which
  claims the admin account. Setup endpoints are rate-limited.
- The SSO client secret is stored in the server database (as it would be in any config file); it is
  never sent back to browsers.
- SSO via OpenID Connect Authorization Code + PKCE, with state, nonce and a browser-bound state cookie
  (prevents login CSRF). Verified email required by default.
- Sessions: 256-bit random token in an `HttpOnly`, `Secure`, `SameSite`, `__Host-` cookie; only its
  SHA-256 is stored. Idle and absolute timeouts. "Sign out everywhere else". Disabling a user kills
  their sessions immediately.
- CSRF: every state-changing request must carry a custom header (impossible cross-site without a
  CORS preflight, which is never allowed) and a matching `Origin`.
- Strict Content-Security-Policy (no inline script, no third-party anything, no framing), Subresource
  Integrity on the app bundle, HSTS, `nosniff`, `no-referrer`, COOP/CORP.
- The UI never inserts user data as HTML, so a malicious file name cannot run script. Downloads are
  always `application/octet-stream`; only images, audio, video and plain text are previewed (HTML,
  SVG, PDF never render inside the app).
- Every file/folder request is checked: owner, or a share on it or a folder above it. Admin status
  grants **no** file access.
- Changing passphrase or recovery key requires proof the vault is unlocked, so a stolen session
  cookie alone cannot lock a user out.
- Rate limiting on all endpoints, tighter on sign-in, user lookup and links.
- SSO directory search is read-only (names, emails, groups). Its token is stored server-side and never
  sent to browsers.
- TrueNAS updates use a key you create for a dedicated user with only the *Apps Write* role, over
  `wss://` only (with an optional pinned certificate fingerprint; the key is never sent before the
  certificate checks out). The key can update/restart apps — it can't read datasets or files. Even so,
  anyone who gets admin on the drive can trigger an update, so keep admin accounts few and use MFA.
- Container runs as non-root, read-only filesystem, all capabilities dropped. SQLite `secure_delete`.

## Limits you should know about (honest list)
1. **The server delivers the app's code.** This is true of every end-to-end encrypted *web* app. If
   an attacker took full control of the server (or the server admin turned malicious), they could
   change the JavaScript to capture passphrases the *next* time users unlock. Protect the host
   accordingly: keep it patched, restrict who has shell/Docker access, and consider making the image
   reproducible from this repository. Encryption still fully protects data at rest, in backups, and
   against database/disk theft or a compromised storage layer.
2. **Lost passphrase + lost recovery key = lost data.** By design; nobody can reset it.
3. **Revoking a share or link** stops future access, but cannot un-share what was already downloaded,
   and the recipient knew that item's key. Re-upload a file if it must be fully re-keyed.
4. **Metadata** in the table above (counts, sizes, timing, who-shares-with-whom) is visible to the server.
5. **Very large downloads** are decrypted in memory. Multi-GB files may fail on phones with little RAM;
   use the admin "max file size" setting to suit your users' devices.
6. **SSO account takeover** gets an attacker a session, but not the files — they still need the vault
   passphrase. Enable MFA in your identity provider anyway.
7. **Group shares and waiting shares trust your SSO and this server to say who someone is.** Whoever
   controls group membership in your SSO (or the server's database) can add a person to a shared group,
   and browsers with access will then encrypt the key to that person. Direct shares to people who've
   already set up their account don't have this weakness (you see and can verify their security code
   before sharing). For the most sensitive data, share with individuals and compare security codes.
8. **Rollback**: a malicious server could serve an *older* complete version of an edited file (old
   metadata together with its old chunks). It can't mix versions or forge content.
9. **Write permission is trusted.** Someone with Write can add, rename and move things inside
   the shared folder, and Delete can remove them. Only grant those to people you'd trust with the files.

## Reporting a vulnerability
Please open a private security advisory on the repository rather than a public issue.
