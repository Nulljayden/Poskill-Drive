// Server-wide configuration that used to come from environment variables, now stored in the
// database and edited through the setup page / Admin page.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { db } from "./db.ts";

export type SetupStage = "sso" | "admin" | "defaults" | "done";

export interface Instance {
  publicUrl: string;          // e.g. https://drive.example.com ("" until set up)
  behindProxy: boolean;       // trust X-Forwarded-* from the directly connected reverse proxy
  oidcIssuer: string;
  oidcClientId: string;
  oidcClientSecret: string;
  oidcScopes: string;
  oidcAdminGroup: string;     // members of this SSO group are made admins when they sign in
  oidcGroupsClaim: string;
  requireVerifiedEmail: boolean; // refuse sign-in when the provider says the email is unverified
  directoryProvider: "none" | "authentik" | "keycloak"; // where name / group search looks people up
  directoryUrl: string;       // Authentik base URL (defaults to the issuer's origin)
  directoryToken: string;     // Authentik API token (Keycloak uses the SSO client's own credentials)
  truenasUrl: string;         // e.g. https://192.168.1.10, for one-click updates
  truenasApiKey: string;
  truenasAppName: string;
  truenasCertSha256: string;  // pinned certificate fingerprint when TrueNAS uses a self-signed certificate
  setupStage: SetupStage;
  setupCodeHash: string;      // SHA-256 of the one-time code printed in the logs
  setupClaimHash: string;     // SHA-256 of the cookie given to the browser that is doing setup
  setupClaimExpires: number;
}

const DEFAULTS: Instance = {
  publicUrl: "",
  behindProxy: true,
  oidcIssuer: "",
  oidcClientId: "",
  oidcClientSecret: "",
  oidcScopes: "openid email profile",
  oidcAdminGroup: "",
  oidcGroupsClaim: "groups",
  requireVerifiedEmail: true,
  directoryProvider: "none",
  directoryUrl: "",
  directoryToken: "",
  truenasUrl: "",
  truenasApiKey: "",
  truenasAppName: "poskill-drive",
  truenasCertSha256: "",
  setupStage: "sso",
  setupCodeHash: "",
  setupClaimHash: "",
  setupClaimExpires: 0,
};

const PREFIX = "instance.";
let cache: Instance | null = null;
let cachedAt = 0; // re-read every few seconds so changes made from the command line are noticed
const listeners: (() => void)[] = [];

export function getInstance(): Instance {
  if (cache && Date.now() - cachedAt < 3000) return cache;
  const rows = db.prepare("SELECT key, value FROM settings WHERE key LIKE 'instance.%'").all() as { key: string; value: string }[];
  const s: any = { ...DEFAULTS };
  for (const r of rows) {
    const k = r.key.slice(PREFIX.length);
    if (k in DEFAULTS) s[k] = JSON.parse(r.value);
  }
  cache = s;
  cachedAt = Date.now();
  return s;
}

export function updateInstance(patch: Partial<Instance>) {
  const stmt = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  db.transaction(() => {
    for (const [k, v] of Object.entries(patch)) if (k in DEFAULTS) stmt.run(PREFIX + k, JSON.stringify(v));
  })();
  cache = null;
  for (const l of listeners) l();
}

/** Called whenever the instance configuration changes (e.g. to drop cached SSO discovery). */
export function onInstanceChange(fn: () => void) {
  listeners.push(fn);
}

export const isSecure = () => getInstance().publicUrl.startsWith("https://");
export const ssoConfigured = () => !!(getInstance().oidcIssuer && getInstance().oidcClientId);

const sha256 = (s: string) => createHash("sha256").update(s).digest();
export function matchesHash(value: unknown, hashHex: string): boolean {
  if (typeof value !== "string" || !value || !hashHex) return false;
  const a = sha256(value);
  const b = Buffer.from(hashHex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
export const hashHex = (s: string) => sha256(s).toString("hex");

/** Creates a fresh one-time setup code and returns it (only the hash is stored). */
export function newSetupCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(20);
  let code = "";
  for (let i = 0; i < 20; i++) code += alphabet[bytes[i] & 31];
  code = code.match(/.{4}/g)!.join("-"); // 100 bits, e.g. ABCD-EFGH-JKLM-NPQR-STUV
  updateInstance({ setupCodeHash: hashHex(code) });
  return code;
}

export function printSetupCode(code: string, log: (s: string) => void = console.log) {
  const line = "=".repeat(64);
  log(`\n${line}\n  POSKILL DRIVE FIRST-TIME SETUP\n\n  Open the drive in your browser and enter this setup code:\n\n      ${code}\n\n  (A new code is printed each time the server starts until setup is finished.)\n${line}\n`);
}
