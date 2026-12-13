// All configuration comes from environment variables (see .env.example).

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") {
    if (fallback === undefined) throw new Error(`Missing required environment variable ${name}`);
    return fallback;
  }
  return v;
}

function bytes(name: string, fallback: string): number {
  const raw = env(name, fallback).trim().toUpperCase();
  const m = raw.match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB|K|M|G|T)?$/);
  if (!m) throw new Error(`Invalid size for ${name}: ${raw}`);
  const mult: Record<string, number> = { B: 1, K: 1024, KB: 1024, M: 1024 ** 2, MB: 1024 ** 2, G: 1024 ** 3, GB: 1024 ** 3, T: 1024 ** 4, TB: 1024 ** 4 };
  return Math.floor(parseFloat(m[1]) * mult[m[2] ?? "B"]);
}

const publicUrl = new URL(env("PUBLIC_URL", "http://localhost:8080"));

export const config = {
  port: parseInt(env("PORT", "8080"), 10),
  host: env("HOST", "0.0.0.0"),
  publicUrl: publicUrl.origin,
  secureCookies: publicUrl.protocol === "https:",
  trustProxy: env("TRUST_PROXY", "false") === "true",
  dataDir: env("DATA_DIR", "./data"),

  oidc: {
    issuer: env("OIDC_ISSUER", ""),
    clientId: env("OIDC_CLIENT_ID", ""),
    clientSecret: env("OIDC_CLIENT_SECRET", ""),
    scopes: env("OIDC_SCOPES", "openid email profile"),
    // Optional: name of the claim that lists the user's groups, and the group that grants admin.
    groupsClaim: env("OIDC_GROUPS_CLAIM", "groups"),
    adminGroup: env("OIDC_ADMIN_GROUP", ""),
    // Only allow plain HTTP issuers when explicitly asked (local testing only).
    allowInsecure: env("OIDC_ALLOW_INSECURE_ISSUER", "false") === "true",
    requireVerifiedEmail: env("OIDC_REQUIRE_VERIFIED_EMAIL", "true") === "true",
  },

  adminEmails: env("ADMIN_EMAILS", "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),

  session: {
    idleMinutes: parseInt(env("SESSION_IDLE_MINUTES", "120"), 10),
    absoluteHours: parseInt(env("SESSION_ABSOLUTE_HOURS", "168"), 10),
  },

  // Defaults used the first time the server starts; afterwards they are edited in the admin panel.
  defaults: {
    globalStorageBytes: bytes("DEFAULT_GLOBAL_STORAGE", "0"), // 0 = unlimited
    userQuotaBytes: bytes("DEFAULT_USER_QUOTA", "10GB"),
    maxFileBytes: bytes("DEFAULT_MAX_FILE_SIZE", "5GB"),
  },

  chunkPlainBytes: 4 * 1024 * 1024, // must match client/src/crypto.ts
};

export const CHUNK_OVERHEAD = 12 + 16; // AES-GCM IV + tag per chunk
export const MAX_CHUNK_BYTES = config.chunkPlainBytes + CHUNK_OVERHEAD;
