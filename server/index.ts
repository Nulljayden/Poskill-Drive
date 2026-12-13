import Fastify from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.ts";
import { audit } from "./db.ts";
import { getInstance, newSetupCode, printSetupCode, updateInstance } from "./instance.ts";
import { setupRoutes } from "./routes-setup.ts";
import { authRoutes, cleanupSessions, loadSession } from "./auth.ts";
import { cleanupStaleUploads, driveRoutes } from "./routes-drive.ts";
import { shareRoutes } from "./routes-share.ts";
import { adminRoutes } from "./routes-admin.ts";
import { systemRoutes } from "./routes-system.ts";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "public");

export async function buildApp() {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers.cookie", "req.headers['x-link-auth']"] },
    // Trust X-Forwarded-For only from the directly connected reverse proxy, and only if one is configured.
    trustProxy: (_addr: string, hop: number) => hop === 0 && getInstance().behindProxy,
    bodyLimit: 256 * 1024,
  });

  await app.register(cookie);
  await app.register(rateLimit, { global: true, max: 600, timeWindow: "1 minute" });

  // ---- security headers on every response ----
  const csp = [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'", // wasm is used for Argon2 key derivation
    "style-src 'self'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "font-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join("; ");
  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("Content-Security-Policy", csp);
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Cross-Origin-Opener-Policy", "same-origin");
    reply.header("Cross-Origin-Resource-Policy", "same-origin");
    reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    if (getInstance().publicUrl.startsWith("https://")) reply.header("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
    if (req.url.startsWith("/api/")) reply.header("Cache-Control", "no-store");
    return payload;
  });

  // ---- session + CSRF protection ----
  app.addHook("onRequest", async (req, reply) => {
    loadSession(req);
    const unsafe = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    if (unsafe && (req.url.startsWith("/api/") || req.url.startsWith("/auth/"))) {
      // A custom header can't be sent cross-site without a CORS preflight, which this server never allows.
      if (req.headers["x-requested-with"] !== "poskill") return reply.code(403).send({ error: "Missing CSRF header" });
      const origin = req.headers.origin;
      const { publicUrl, setupStage } = getInstance();
      // The SSO setup step is exempt while setting up, so a mistyped public address can be corrected.
      const fixingSetup = req.url.startsWith("/api/setup/sso") && setupStage !== "done";
      if (origin && publicUrl && origin !== publicUrl && !fixingSetup) return reply.code(403).send({ error: "Bad origin" });
    }
  });

  app.setErrorHandler((err: any, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    reply.code(status).send({ error: status >= 500 ? "Server error" : err.message });
  });

  app.get("/healthz", async () => ({ ok: true }));
  authRoutes(app);
  setupRoutes(app);
  driveRoutes(app);
  shareRoutes(app);
  adminRoutes(app);
  systemRoutes(app);

  if (existsSync(publicDir)) {
    await app.register(fastifyStatic, {
      root: publicDir,
      index: false,
      wildcard: false,
      cacheControl: false,
      setHeaders: (reply, path) => {
        reply.header("Cache-Control", path.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
    const indexHtml = (_req: any, reply: any) => reply.header("Cache-Control", "no-cache").sendFile("index.html");
    app.get("/", indexHtml);
    app.get("/s/:id", indexHtml); // share links
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "Not found" }));
  }
  return app;
}

const command = process.argv[2];
if (command === "reset-sso") {
  // Emergency: if SSO settings stop working, run inside the container:
  //   node dist/server.js reset-sso
  // then reopen the drive in a browser. Files, users and keys are untouched.
  updateInstance({ setupStage: "sso" });
  audit(null, "setup.reset_sso", "via command line");
  printSetupCode(newSetupCode());
  console.log("SSO setup has been reopened. Open the drive in your browser and enter the code above.\nThe person who signs in will be made an admin.");
  process.exit(0);
} else if (process.env.NODE_ENV !== "test-import") {
  const app = await buildApp();
  await app.listen({ port: config.port, host: config.host });
  if (getInstance().setupStage === "sso" || getInstance().setupStage === "admin") printSetupCode(newSetupCode());
  else if (getInstance().setupStage === "defaults") console.log("Setup almost done: sign in as the admin to choose the default settings.");
  const tick = async () => {
    try {
      cleanupSessions();
      await cleanupStaleUploads();
    } catch (e) {
      app.log.error(e);
    }
  };
  setInterval(tick, 15 * 60_000).unref();
  tick();
}
