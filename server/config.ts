// Only low-level process settings live here. They all have sensible defaults, so the container
// needs no environment variables. Everything else (SSO, public address, limits) is configured
// in the browser: the first-run setup page and then the Admin page.
const env = (name: string, fallback: string) => process.env[name] || fallback;

export const config = {
  port: parseInt(env("PORT", "8080"), 10),
  host: env("HOST", "0.0.0.0"),
  dataDir: env("DATA_DIR", "/data"),
  chunkPlainBytes: 4 * 1024 * 1024, // must match client/src/crypto.ts
};

export const CHUNK_OVERHEAD = 12 + 16; // AES-GCM IV + tag per chunk
export const MAX_CHUNK_BYTES = config.chunkPlainBytes + CHUNK_OVERHEAD;
