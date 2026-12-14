# Poskill Drive

A self-hosted file drive where **only the owner of a file can read it**. Files, file names and folder
names are encrypted on the user's own device before upload. The server, its admins and anyone who
steals the disks or the database see only random bytes.

- **Sign in with SSO** (any OpenID Connect provider: Authentik, Keycloak, Authelia, Google, Microsoft Entra, Okta…)
- **End-to-end encrypted** files and folders, with a per-user vault passphrase + recovery key
- **Share** with other users (encrypted to their key) or with a **link** (optional password, expiry, download limit)
- **Everyday tools in the browser**: edit text files, zip / unzip (.zip, .tar, .tar.gz, .gz), download folders as zip,
  upload whole folders, copy, move and delete many items at once, filter and sort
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

No environment variables are needed. You start the container, open it in a browser, and a setup
page walks you through connecting SSO, creating the admin account and choosing the default limits.

### 1. Requirements
- Docker (TrueNAS SCALE, Portainer, plain Docker)
- A domain name and an **HTTPS** reverse proxy in front (Caddy, Traefik, Nginx Proxy Manager, Cloudflare Tunnel…).
  HTTPS is mandatory: browsers only allow the encryption features and "install app" on HTTPS sites.
- An OpenID Connect / SSO provider

### 2a. TrueNAS SCALE (Install via YAML)
1. **Datasets → Add Dataset**, e.g. `tank/apps/poskill-drive`, preset **Apps** (owned by `apps`, UID 568).
2. **Apps → Discover Apps → ⋮ → Install via YAML**, name it `poskill-drive`, paste
   [`deploy/truenas.yaml`](deploy/truenas.yaml) (change the dataset path if yours differs), **Save**.
3. Point your reverse proxy at `<nas-ip>:8080` with HTTPS.
4. Turn on periodic snapshots for the dataset.

If the image pull fails with "denied" / "unauthorized", the package is still private: on GitHub open
your profile → **Packages → poskill-drive → Package settings → Change visibility → Public**
(the image contains only the app's code, no data or secrets). Or keep it private and add a GHCR
credential under **Apps → Configuration**.

### 2b. Any other Docker host
```bash
git clone https://github.com/nulljayden/poskill-drive.git
```
```bash
cd poskill-drive && mkdir -p data && sudo chown 1000:1000 data
```
```bash
docker compose up -d --build
```
Then point your reverse proxy at `127.0.0.1:8080`. Example Caddyfile:
```
drive.example.com {
    reverse_proxy 127.0.0.1:8080
}
```
Each upload request is at most ~4 MB; on Nginx set `client_max_body_size 8m;`.

### 3. Create the SSO application
In your identity provider, create an **OpenID Connect** application, **confidential** client:

| Setting | Value |
|---|---|
| Redirect / callback URI | `https://drive.example.com/auth/callback` (the setup page shows the exact one) |
| Scopes | `openid email profile` (+ `groups` if you want an "admins" group) |

Note the **issuer URL**, **client ID** and **client secret**:
- Authentik: `https://auth.example.com/application/o/<slug>/`
- Keycloak: `https://auth.example.com/realms/<realm>`
- Google: `https://accounts.google.com`
- Microsoft Entra: `https://login.microsoftonline.com/<tenant-id>/v2.0`

### 4. Run the setup page
1. Open `https://drive.example.com`. You'll see **Poskill Drive setup**.
2. Get the **setup code** from the container logs (TrueNAS: **Apps → poskill-drive → Workloads → View logs**;
   Docker: `docker logs poskill-drive`). It looks like `ABCD-EFGH-JKLM-NPQR-STUV`. This stops anyone
   else who reaches the page first from taking over the server.
3. Enter the code, check the public address, and fill in the SSO issuer, client ID and secret.
   The server tests the connection before saving.
4. **Sign in with SSO.** That account becomes the administrator. While setup is unfinished, nobody
   else can sign in, and only the browser that entered the code can claim admin.
5. Choose the default limits (storage cap, per-user quota, max file size, sign-ups, links, session length).
6. Choose your vault passphrase and save your recovery key. Done.

Everything can be changed later in **Admin**, including the SSO settings.

**Locked out after changing SSO settings?** Open a shell in the container (TrueNAS: Workloads → Shell) and run:
```bash
node dist/server.js reset-sso
```
It prints a new setup code and reopens step 1. Files, users and keys are untouched; whoever signs in
through the reopened setup is made an admin.

---

## Install on a phone
- **iPhone / iPad:** open the site in **Safari** → Share button → **Add to Home Screen**.
- **Android:** open in **Chrome** → menu (⋮) → **Install app** (or "Add to Home screen").

It then opens full-screen with its own icon like a normal app.

---

## Admin settings
| Setting | Meaning |
|---|---|
| Single sign-on | Public address, SSO issuer / client, scopes, an optional SSO group whose members become admins |
| Total storage limit | Cap across all users together. 0 = unlimited |
| Default per-user quota | Applies to every user without an override. 0 = unlimited |
| Per-user quota | Set in the Users table → "Quota". `default` returns them to the default |
| Max file size | Largest single file. 0 = unlimited |
| Allowed email domains | Only these domains may sign in (in addition to whatever your SSO allows) |
| Create accounts automatically | Off = only users that already exist can sign in |
| Allow public share links / max link lifetime | Turn links off entirely, or force them to expire |
| Session length | Sign out after inactivity, and after a maximum time regardless |

Admins can also disable users (signs them out everywhere), make/remove admins, delete a user and all
their data, and read the audit log (sign-ins, shares, admin actions — never file names).

### Working with files
Everything below happens on your device, so it works the same with end-to-end encryption:

| What | How |
|---|---|
| **Edit a text file** | Click it (or **⋮ → Edit**). Notes, Markdown, CSV, JSON, YAML, configs, code… up to 20 MB. **Ctrl/⌘+S** saves. If someone else saved the file while you were editing, you're asked whether to overwrite or save your version as a copy. Shares and links keep pointing at the file. |
| **New text file** | **New → Text file** |
| **Zip** | Select items (checkboxes) → **Compress**, or **⋮ → Compress to zip**. Up to 4 GB per zip. |
| **Unzip** | **⋮ → Extract here** on a `.zip`, `.tar`, `.tar.gz`/`.tgz` or `.gz`. It's unpacked into a new folder next to it. |
| **Download several / a folder** | Select → **Download**, or **⋮ → Download as zip** on a folder |
| **Upload a folder** | **New → Upload a folder**, or drag a folder onto the page (desktop) |
| **Copy / move / delete many** | Select → **Copy to…**, **Move to…**, **Delete**. **⋮ → Make a copy** duplicates in place. From *Shared with me*, **Save a copy to…** puts a copy in your own drive. |
| **Between your drive and shared folders** | In the Copy / Move picker, switch between **My Drive** and **Shared with me** (folders you have Write on). Copying works both ways. Moving into someone's shared folder makes them the owner (it uses their storage); moving out of a shared folder into your drive needs Write **and** Delete there. Shares and links you had set on moved items are removed — they get access from their new folder. |
| **Find something in a folder** | **Filter this folder** box, and sort by name, newest or largest |

Large zips and archives are processed in your browser's memory; on phones keep them to a few hundred MB.
Copying re-encrypts the file with a new key (the server can't copy encrypted files for you).

### Sharing with people and groups
Open a file or folder's **⋮ → Share**, type part of someone's **name** (or email) and pick them.
Choose what they may do:

| Permission | Lets them |
|---|---|
| **Read** | Open, preview and download (always included) |
| **Write** | Upload into the folder, create folders, rename, move things around inside it |
| **Delete** | Delete things inside the folder |
| **Admin** | Share it with others and create links (never more than they have themselves) |

Permissions are per share and can be changed or removed any time from the same dialog. Files people
add to your shared folder count against **your** storage, because they're in your drive.

**Someone who has never signed in?** Share anyway. Their entry shows *"Waiting for them to sign in"*.
After they sign in and choose a passphrase, your browser (or that of anyone with Admin on the item)
finishes the share automatically the next time it's open. The server can't do this step itself,
because it never has the keys.

### SSO directory (find anyone by name, share with groups) — optional
Without this, the search finds only people who've already signed in to the drive (or type a full email).
Admin → **SSO directory**:
- **Authentik**: Directory → Tokens and App passwords → Create, intent **API Token**, owned by a user
  that may view users and groups (a dedicated service account is best). Paste the token. Address can be
  left blank (uses your SSO issuer's server).
- **Keycloak**: on the drive's client turn on *Client authentication* and *Service accounts roles*, then
  under *Service accounts roles* assign **realm-management → view-users**. No token needed.

**Test & save** only saves if a test search works. Group shares follow the group: new members get
access (once they've set up their account), removed members lose it within about 10 minutes.

### Updates (one click, through TrueNAS) — optional
Admin → **Updates** shows the running version and whether a newer image has been published.
To update from there, connect TrueNAS once:
1. TrueNAS → Credentials → Users → **Add** a user just for this (e.g. `drive-updater`), no shell, no SMB.
2. Credentials → Groups → **Privileges** → Add a privilege with only the **Apps Write** role, for that user's group.
3. Top-right user menu → **API Keys** → Add, for that user. Copy the key.
4. In Admin → Updates enter `https://<your TrueNAS>`, the key and the app name (as shown in TrueNAS → Apps).
   If TrueNAS uses its default self-signed certificate, you'll be shown its fingerprint; compare it with
   Credentials → Certificates in TrueNAS and click *trust* only if it matches.

**Update now** asks TrueNAS to pull the newest image and redeploy the app (about a minute of downtime;
files and settings are kept). Only `https://` is accepted — TrueNAS revokes any API key sent over plain http.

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
In another terminal:
```bash
DATA_DIR=./data npm run dev
```
Open http://localhost:8080, take the setup code from the terminal, and use issuer
`http://localhost:9000`, client ID `poskill-dev`, secret `dev-secret-not-for-production`
(the fake SSO accepts any username). Tests: `npm test` (crypto unit tests), and with both running,
`SERVER_LOG=<server log file> node tests/e2e.mjs` on a fresh data folder (full browser test including setup).

## Project layout
```
server/   Node.js API (Fastify + SQLite). Never sees keys or plaintext.
client/   The web/phone app. All encryption is in client/src/crypto.ts.
scripts/  Build script and the development-only fake SSO provider.
tests/    Crypto unit tests and the end-to-end browser test.
```
