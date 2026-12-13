# Poskill Drive

A self-hosted file drive where **only the owner of a file can read it**. Files, file names and folder
names are encrypted on the user's own device before upload. The server, its admins and anyone who
steals the disks or the database see only random bytes.

- **Sign in with SSO** (any OpenID Connect provider: Authentik, Keycloak, Authelia, Google, Microsoft Entra, Okta…)
- **End-to-end encrypted** files and folders, with a per-user vault passphrase + recovery key
- **Share** with other users (encrypted to their key) or with a **link** (optional password, expiry, download limit)
- **Admin limits**: total storage cap, default per-user quota, per-user overrides, max file size, allowed email domains, sign-up on/off
- **Admins cannot see anyone's files** — there is no admin feature that can, by design
- **Phone app**: installs to the home screen on iOS and Android (Progressive Web App), works on desktop browsers too
- Single Docker container, SQLite database, files stored on a normal folder/dataset

See [SECURITY.md](SECURITY.md) for exactly what is protected, how, and the limits.

---

## How sign-in works (read this first)

There are two separate secrets, on purpose:

1. **SSO** proves *who you are* to the server.
2. Your **vault passphrase** is what actually decrypts your files. It never leaves your device.

If the server only relied on SSO, whoever runs SSO (or the server) could get into your files. With
the passphrase, they can't. The first time each user signs in they choose a passphrase and are given
a **recovery key** to store safely. **If a user loses both, nobody can recover their files** — not
even the admin. That is the price of "no one else can ever see it".

Users can tick *"Stay unlocked on this device"* so their phone doesn't ask every time.

---

## Deploy

### 1. Requirements
- Docker (TrueNAS SCALE "Custom App", Portainer, plain Docker — anything works)
- A domain name and an **HTTPS** reverse proxy in front (Caddy, Traefik, Nginx Proxy Manager, Cloudflare Tunnel…).
  HTTPS is mandatory: browsers only allow the encryption features and "install app" on HTTPS sites.
- An OIDC/SSO provider

### 2. Create the SSO client in your identity provider
Create an **OAuth2/OpenID Connect** application:

| Setting | Value |
|---|---|
| Client type | Confidential |
| Redirect / callback URI | `https://drive.example.com/auth/callback` |
| Scopes | `openid email profile` (+ `groups` if you want admin-by-group) |
| Signing | RS256 / ES256 (defaults are fine) |

Copy the **issuer URL**, **client ID** and **client secret**.
- Authentik issuer looks like `https://auth.example.com/application/o/<slug>/`
- Keycloak: `https://auth.example.com/realms/<realm>`
- Google: `https://accounts.google.com`
- Microsoft Entra: `https://login.microsoftonline.com/<tenant-id>/v2.0`

### 3. Configure and start
```bash
git clone https://github.com/nulljayden/poskill-drive.git
```
```bash
cd poskill-drive && cp .env.example .env
```
Edit `.env` (PUBLIC_URL, OIDC_*, ADMIN_EMAILS or OIDC_ADMIN_GROUP), then:
```bash
docker compose up -d --build
```
Point your reverse proxy at `127.0.0.1:8080`. Example Caddyfile:
```
drive.example.com {
    reverse_proxy 127.0.0.1:8080
}
```
Upload size: each request carries at most ~4 MB, so no special proxy body-size settings are needed
(Nginx's default 1 MB is too small, though — set `client_max_body_size 8m;`).

### TrueNAS SCALE (Install via YAML)
Use [`deploy/truenas.yaml`](deploy/truenas.yaml). It pulls the ready-made image
`ghcr.io/nulljayden/poskill-drive` (built automatically by GitHub Actions) and keeps all settings
in the one file, so nothing needs to be cloned or built on the NAS.

1. **Datasets → Add Dataset**, e.g. `tank/apps/poskill-drive`, preset **Apps** (owned by `apps`, UID 568).
2. Open `deploy/truenas.yaml`, replace every value marked `CHANGE` (dataset path, `PUBLIC_URL`, SSO details, admin email).
3. **Apps → Discover Apps → ⋮ → Install via YAML**, name it `poskill-drive`, paste the file, **Save**.
4. Point your reverse proxy at `<nas-ip>:8080` with HTTPS.
5. Turn on periodic snapshots for the dataset.

If the image pull fails with "denied" / "unauthorized", the package is still private: on GitHub open
your profile → **Packages → poskill-drive → Package settings → Change visibility → Public**
(the image contains only the app's code, no data or secrets). Alternatively keep it private and add a
GHCR credential under **Apps → Configuration → Manage Container Images / Registries**.

### 4. First sign-in
Open `https://drive.example.com`, sign in, choose a passphrase, save the recovery key.
If `ADMIN_EMAILS` / `OIDC_ADMIN_GROUP` are not set, the first person to sign in becomes admin.
Go to **Admin** to set storage limits.

---

## Install on a phone
- **iPhone / iPad:** open the site in **Safari** → Share button → **Add to Home Screen**.
- **Android:** open in **Chrome** → menu (⋮) → **Install app** (or "Add to Home screen").

It then opens full-screen with its own icon like a normal app.

---

## Admin settings
| Setting | Meaning |
|---|---|
| Total storage limit | Cap across all users together. 0 = unlimited |
| Default per-user quota | Applies to every user without an override. 0 = unlimited |
| Per-user quota | Set in the Users table → "Quota". `default` returns them to the default |
| Max file size | Largest single file. 0 = unlimited |
| Allowed email domains | Only these domains may sign in (in addition to whatever your SSO allows) |
| Create accounts automatically | Off = only users that already exist can sign in |
| Allow public share links / max link lifetime | Turn links off entirely, or force them to expire |

Admins can also disable users (signs them out everywhere), make/remove admins, delete a user and all
their data, and read the audit log (sign-ins, shares, admin actions — never file names).

Quotas count encrypted size (about 28 bytes more per 4 MB than the original).

---

## Backups
Back up the whole `DATA_DIR` (`drive.db*` and `blobs/`) together — ZFS snapshots are ideal. The
backup is encrypted data: restoring it is safe, and it is useless to anyone who steals it. Users
still need their own passphrase or recovery key to read anything.

## Local development
```bash
npm install
```
```bash
npm run mock-idp
```
In another terminal (uses the fake SSO, where any username works):
```bash
PUBLIC_URL=http://localhost:8080 OIDC_ISSUER=http://localhost:9000 OIDC_CLIENT_ID=poskill-dev OIDC_CLIENT_SECRET=dev-secret-not-for-production OIDC_ALLOW_INSECURE_ISSUER=true OIDC_SCOPES="openid email profile groups" OIDC_ADMIN_GROUP=drive-admins npm run dev
```
Tests: `npm test` (crypto unit tests) and `node tests/e2e.mjs` (full browser test against the running dev setup).

## Project layout
```
server/   Node.js API (Fastify + SQLite). Never sees keys or plaintext.
client/   The web/phone app. All encryption is in client/src/crypto.ts.
scripts/  Build script and the development-only fake SSO provider.
tests/    Crypto unit tests and the end-to-end browser test.
```
