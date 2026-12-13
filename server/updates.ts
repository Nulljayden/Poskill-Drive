// Version info, update checks (against the published image on GitHub Container Registry) and
// one-click updates through the TrueNAS API.
//
// TrueNAS facts this relies on (checked against the TrueNAS middleware source, 24.10 – 25.10):
//  - 25.04+: JSON-RPC 2.0 over wss://<nas>/api/current. 24.10: legacy protocol over wss://<nas>/websocket.
//  - auth.login_with_api_key(key) -> true/false. TrueNAS REVOKES a key that is sent over plain http/ws,
//    so only https/wss is ever used here.
//  - app.pull_images(app_name, {redeploy: true}) is a job and needs only the APPS_WRITE role.
import WebSocket from "ws";
import tls from "node:tls";
import { getInstance, updateInstance } from "./instance.ts";
import { httpError } from "./access.ts";

export const version = {
  revision: process.env.APP_REVISION || "dev",
  builtAt: process.env.APP_BUILT_AT || "",
  image: process.env.IMAGE_REPO || "ghcr.io/nulljayden/poskill-drive",
  tag: process.env.IMAGE_TAG || "",
};

// ---------- is a newer image published? ----------
let latestCache: { at: number; value: { revision: string; createdAt: string } | null; error?: string } | null = null;

async function ghcrJson(url: string, token: string, accept: string) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: accept }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`registry answered ${r.status}`);
  return r.json();
}

export async function latestPublished(force = false) {
  if (!force && latestCache && Date.now() - latestCache.at < 30 * 60_000) return latestCache;
  try {
    if (!version.tag) throw new Error("this build doesn't know which image tag it came from");
    const repo = version.image.replace(/^ghcr\.io\//, "");
    const tok = await (await fetch(`https://ghcr.io/token?scope=repository:${repo}:pull&service=ghcr.io`, { signal: AbortSignal.timeout(10_000) })).json();
    const ACCEPT_INDEX = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";
    const REV = "org.opencontainers.image.revision", CREATED = "org.opencontainers.image.created";
    let m = await ghcrJson(`https://ghcr.io/v2/${repo}/manifests/${version.tag}`, tok.token, ACCEPT_INDEX);
    // Newer builds put the version on the image index itself; older ones only in the image config.
    let ann = m.annotations ?? {};
    if (!ann[REV] && m.manifests) {
      const amd = m.manifests.find((x: any) => x.platform?.os === "linux" && x.platform?.architecture === "amd64");
      if (!amd) throw new Error("no linux/amd64 image found");
      m = await ghcrJson(`https://ghcr.io/v2/${repo}/manifests/${amd.digest}`, tok.token, ACCEPT_INDEX);
      ann = m.annotations ?? {};
    }
    if (!ann[REV]) {
      const cfg = await ghcrJson(`https://ghcr.io/v2/${repo}/blobs/${m.config.digest}`, tok.token, "application/json");
      ann = cfg.config?.Labels ?? {};
    }
    latestCache = { at: Date.now(), value: { revision: ann[REV] ?? "", createdAt: ann[CREATED] ?? "" } };
  } catch (e: any) {
    latestCache = { at: Date.now(), value: null, error: `Couldn't check for updates: ${e.message}` };
  }
  return latestCache;
}

// ---------- TrueNAS ----------
function wsBase(raw: string): URL {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw httpError(400, "Enter the TrueNAS address, like https://192.168.1.10"); }
  if (u.protocol !== "https:") throw httpError(400, "Use https:// for TrueNAS. TrueNAS revokes API keys that are sent over plain http.");
  return new URL(`wss://${u.host}`);
}

/** Gets the SHA-256 fingerprint of the certificate a server presents, without sending anything else. */
export function fetchCertFingerprint(raw: string): Promise<string> {
  const u = wsBase(raw);
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: u.hostname, port: Number(u.port || 443), servername: /^[\d.]+$/.test(u.hostname) ? undefined : u.hostname, rejectUnauthorized: false, timeout: 8000 }, () => {
      const fp = sock.getPeerCertificate().fingerprint256;
      sock.end();
      fp ? resolve(fp) : reject(new Error("no certificate"));
    });
    sock.on("error", reject);
    sock.on("timeout", () => { sock.destroy(); reject(new Error("timed out")); });
  });
}

type Call = (method: string, params: unknown[]) => Promise<any>;

/** Opens an authenticated session to TrueNAS and runs `fn`. Tries the current API first, then the 24.10 one. */
async function withTrueNas<T>(cfg: { url: string; apiKey: string; certSha256: string }, fn: (call: Call) => Promise<T>): Promise<T> {
  const base = wsBase(cfg.url);
  for (const style of ["jsonrpc", "legacy"] as const) {
    const url = `${base.origin}${style === "jsonrpc" ? "/api/current" : "/websocket"}`;
    let ws: WebSocket;
    try {
      ws = await openSocket(url, cfg.certSha256);
    } catch (e: any) {
      if (style === "jsonrpc" && /Unexpected server response: (404|400)/.test(e.message)) continue; // older TrueNAS
      throw e;
    }
    try {
      let seq = 0;
      const pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
      ws.on("message", (data) => {
        let msg: any;
        try { msg = JSON.parse(String(data)); } catch { return; }
        const p = msg.id !== undefined ? pending.get(String(msg.id)) : undefined;
        if (!p) return;
        pending.delete(String(msg.id));
        if (msg.error) p.reject(new Error(msg.error.data?.reason ?? msg.error.reason ?? msg.error.message ?? "TrueNAS error"));
        else p.resolve(msg.result);
      });
      ws.on("close", () => { for (const p of pending.values()) p.reject(new Error("TrueNAS closed the connection")); pending.clear(); });
      const call: Call = (method, params) => new Promise((resolve, reject) => {
        const id = String(++seq);
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify(style === "jsonrpc" ? { jsonrpc: "2.0", id, method, params } : { msg: "method", id, method, params }));
        setTimeout(() => { if (pending.delete(id)) reject(new Error(`TrueNAS didn't answer ${method}`)); }, 15_000);
      });
      if (style === "legacy") await legacyHandshake(ws);
      const ok = await call("auth.login_with_api_key", [cfg.apiKey]);
      if (ok !== true) throw httpError(400, "TrueNAS rejected the API key.");
      return await fn(call);
    } finally {
      ws.close();
    }
  }
  throw httpError(502, "Couldn't find the TrueNAS API at that address.");
}

function openSocket(url: string, pinned: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    // With a pinned fingerprint, normal CA checks are skipped and the exact certificate is required instead.
    const ws = new WebSocket(url, { rejectUnauthorized: !pinned, handshakeTimeout: 10_000, maxPayload: 16 * 1024 * 1024 });
    ws.once("upgrade", (res) => {
      if (!pinned) return;
      const fp = (res.socket as tls.TLSSocket).getPeerCertificate().fingerprint256;
      if (fp !== pinned) {
        ws.terminate();
        reject(httpError(400, "TrueNAS's certificate has changed since you trusted it. Re-check and trust the new certificate in Admin."));
      }
    });
    ws.once("open", () => resolve(ws));
    ws.once("error", (e: any) => {
      if (/self[- ]signed|unable to verify|certificate/i.test(e.message)) reject(Object.assign(httpError(400, "TrueNAS uses a certificate this server can't verify (normal for a self-signed certificate)."), { untrusted: true }));
      else reject(e);
    });
  });
}

function legacyHandshake(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMsg = (data: WebSocket.RawData) => {
      const m = JSON.parse(String(data));
      if (m.msg === "connected") { ws.off("message", onMsg); resolve(); }
      else if (m.msg === "failed") reject(new Error("TrueNAS refused the connection"));
    };
    ws.on("message", onMsg);
    ws.send(JSON.stringify({ msg: "connect", version: "1", support: ["1"] }));
  });
}

export function trueNasStatus() {
  const i = getInstance();
  return { configured: !!(i.truenasUrl && i.truenasApiKey), url: i.truenasUrl, appName: i.truenasAppName, hasKey: !!i.truenasApiKey, certPinned: !!i.truenasCertSha256, certSha256: i.truenasCertSha256 };
}

/** Saves TrueNAS settings after proving they work (log in + find the app). */
export async function saveTrueNas(b: { url?: string; apiKey?: string; appName?: string; trustCertSha256?: string }) {
  const i = getInstance();
  const cfg = {
    url: String(b.url ?? "").trim().replace(/\/+$/, ""),
    apiKey: b.apiKey ? String(b.apiKey).trim() : i.truenasApiKey,
    certSha256: b.trustCertSha256 !== undefined ? String(b.trustCertSha256) : i.truenasUrl === String(b.url ?? "").trim().replace(/\/+$/, "") ? i.truenasCertSha256 : "",
  };
  const appName = String(b.appName ?? "").trim() || "poskill-drive";
  if (!cfg.apiKey) throw httpError(400, "Enter a TrueNAS API key.");
  try {
    await withTrueNas(cfg, async (call) => {
      const apps = await call("app.query", [[["name", "=", appName]]]);
      if (!Array.isArray(apps) || !apps.length) throw httpError(400, `Connected to TrueNAS, but there is no app named "${appName}".`);
    });
  } catch (e: any) {
    if (e.untrusted) return { ok: false, untrusted: true, fingerprint: await fetchCertFingerprint(cfg.url), message: e.message };
    throw e.statusCode ? e : httpError(502, `Couldn't connect to TrueNAS: ${e.message}`);
  }
  updateInstance({ truenasUrl: cfg.url, truenasApiKey: cfg.apiKey, truenasAppName: appName, truenasCertSha256: cfg.certSha256 });
  return { ok: true };
}

/** Asks TrueNAS to pull the newest image and restart this app. This server will be stopped and replaced. */
export async function triggerUpdate(): Promise<void> {
  const i = getInstance();
  if (!i.truenasUrl || !i.truenasApiKey) throw httpError(400, "Connect TrueNAS first.");
  await withTrueNas({ url: i.truenasUrl, apiKey: i.truenasApiKey, certSha256: i.truenasCertSha256 }, (call) => call("app.pull_images", [i.truenasAppName, { redeploy: true }]));
}
