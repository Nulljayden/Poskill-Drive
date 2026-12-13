// First-run setup and later SSO changes. Nothing here ever touches user files or keys.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { audit, now } from "./db.ts";
import { cookieOpts, discoverOidc, requireAdmin, SETUP_COOKIE } from "./auth.ts";
import { getInstance, hashHex, matchesHash, updateInstance, type Instance } from "./instance.ts";
import { getSettings } from "./settings.ts";
import { applySettings } from "./routes-admin.ts";
import { httpError } from "./access.ts";

function cleanPublicUrl(v: unknown): string {
  let u: URL;
  try { u = new URL(String(v ?? "").trim()); } catch { throw httpError(400, "The public address must be a full URL, like https://drive.example.com"); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw httpError(400, "The public address must use https:// (browsers only allow encryption on secure sites).");
  return u.origin;
}

const text = (v: unknown, max = 500) => String(v ?? "").trim().slice(0, max);

/** Validates SSO fields and checks the provider is reachable before anything is saved. */
async function ssoPatch(b: any, current: Instance): Promise<Partial<Instance>> {
  const issuer = text(b.oidcIssuer);
  const clientId = text(b.oidcClientId);
  const clientSecret = b.oidcClientSecret ? text(b.oidcClientSecret, 2000) : current.oidcClientSecret; // blank = keep
  if (!issuer || !clientId) throw httpError(400, "Enter the SSO issuer URL and client ID.");
  try {
    await discoverOidc(issuer, clientId, clientSecret);
  } catch (e: any) {
    throw httpError(400, `Couldn't connect to the SSO provider at that issuer URL: ${e.message}`);
  }
  const scopes = text(b.oidcScopes) || "openid email profile";
  if (!scopes.split(/\s+/).includes("openid")) throw httpError(400, "Scopes must include openid.");
  return {
    publicUrl: cleanPublicUrl(b.publicUrl),
    behindProxy: b.behindProxy !== false,
    oidcIssuer: issuer,
    oidcClientId: clientId,
    oidcClientSecret: clientSecret,
    oidcScopes: scopes,
    oidcAdminGroup: text(b.oidcAdminGroup, 200),
    oidcGroupsClaim: text(b.oidcGroupsClaim, 100) || "groups",
    requireVerifiedEmail: b.requireVerifiedEmail !== false,
  };
}

const ssoView = (i: Instance) => ({
  publicUrl: i.publicUrl, behindProxy: i.behindProxy, oidcIssuer: i.oidcIssuer, oidcClientId: i.oidcClientId,
  hasClientSecret: !!i.oidcClientSecret, oidcScopes: i.oidcScopes, oidcAdminGroup: i.oidcAdminGroup, oidcGroupsClaim: i.oidcGroupsClaim,
  requireVerifiedEmail: i.requireVerifiedEmail,
});

function hasClaim(req: FastifyRequest) {
  const i = getInstance();
  return i.setupClaimExpires > now() && matchesHash(req.cookies[SETUP_COOKIE], i.setupClaimHash);
}

export function setupRoutes(app: FastifyInstance) {
  app.get("/api/setup/status", async (req) => {
    const i = getInstance();
    const claimed = hasClaim(req);
    return { stage: i.setupStage, claimed, sso: claimed ? ssoView(i) : null };
  });

  // Step 1: SSO + public address. Needs the setup code from the server logs (or the cookie from a
  // previous successful step, so a typo in the SSO settings can be fixed without the code).
  app.post("/api/setup/sso", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const i = getInstance();
    if (i.setupStage !== "sso" && i.setupStage !== "admin") throw httpError(409, "Setup is already finished.");
    const b = req.body as any;
    const code = text(b.setupCode, 40).toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/(.{4})(?=.)/g, "$1-");
    if (!hasClaim(req) && !matchesHash(code, i.setupCodeHash)) {
      audit(null, "setup.bad_code", "", req.ip);
      throw httpError(403, "That setup code is not right. Copy it from the server's logs.");
    }
    const patch = await ssoPatch(b, i);
    const claim = randomBytes(32).toString("base64url");
    updateInstance({ ...patch, setupStage: "admin", setupClaimHash: hashHex(claim), setupClaimExpires: now() + 3600_000 });
    reply.setCookie(SETUP_COOKIE, claim, { ...cookieOpts(3600), secure: patch.publicUrl!.startsWith("https://") });
    audit(null, "setup.sso_saved", patch.oidcIssuer!, req.ip);
    return { ok: true, callbackUrl: `${patch.publicUrl}/auth/callback` };
  });

  // Step 3 (after the admin has signed in): default limits.
  app.put("/api/setup/defaults", { preHandler: requireAdmin }, async (req) => {
    if (getInstance().setupStage !== "defaults") throw httpError(409, "Setup is already finished.");
    applySettings(req.body as any, req.user!.id, req.ip);
    updateInstance({ setupStage: "done", setupCodeHash: "" });
    audit(req.user!.id, "setup.finished", "", req.ip);
    return { ok: true, settings: getSettings() };
  });

  // Later changes to SSO, from the Admin page.
  app.get("/api/admin/sso", { preHandler: requireAdmin }, async () => ssoView(getInstance()));
  app.put("/api/admin/sso", { preHandler: requireAdmin, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const patch = await ssoPatch(req.body, getInstance());
    updateInstance(patch);
    audit(req.user!.id, "admin.sso_changed", `${patch.oidcIssuer} ${patch.publicUrl}`, req.ip);
    return ssoView(getInstance());
  });
}
