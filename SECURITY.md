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
  HKDF + AES-GCM). Sharing a folder shares everything inside it. Recipients get read-only access.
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

## Reporting a vulnerability
Please open a private security advisory on the repository rather than a public issue.
