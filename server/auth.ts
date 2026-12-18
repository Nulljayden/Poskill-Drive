import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as oidc from "openid-client";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { audit, db, now } from "./db.ts";
import { getSettings } from "./settings.ts";
import { linkSharesToUser } from "./access.ts";
import { getInstance, isSecure, matchesHash, onInstanceChange, ssoConfigured, updateInstance } from "./instance.ts";

// "__Host-" cookies are locked to this exact site and HTTPS; plain names are used only for local http testing.
export const sessionCookie = () => (isSecure() ? "__Host-sid" : "sid");
const stateCookie = () => (isSecure() ? "__Host-oidc" : "oidc");
export const SETUP_COOKIE = "setup";

export interface User {
  id: string;
  email: string;
  name: string;
  is_admin: number;
  disabled: number;
  quota_bytes: number | null;
  used_bytes: number;
}

declare module "fastify" {
  interface FastifyRequest {
    user?: User;
    sessionHash?: string;
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

let oidcConfig: oidc.Configuration | null = null;
onInstanceChange(() => (oidcConfig = null));

/** Fetches the provider's settings. Plain http is only allowed for a provider on this same machine (testing). */
export async function discoverOidc(issuer: string, clientId: string, clientSecret: string): Promise<oidc.Configuration> {
  const url = new URL(issuer);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("The SSO issuer URL must start with https://");
  const opts = url.protocol === "http:" ? { execute: [oidc.allowInsecureRequests] } : undefined;
  return oidc.discovery(url, clientId, clientSecret || undefined, undefined, opts);
}

async function getOidc(): Promise<oidc.Configuration> {
  if (oidcConfig) return oidcConfig;
  const i = getInstance();
  if (!ssoConfigured()) throw Object.assign(new Error("Single sign-on has not been set up yet."), { statusCode: 503 });
  oidcConfig = await discoverOidc(i.oidcIssuer, i.oidcClientId, i.oidcClientSecret);
  return oidcConfig;
}

export const cookieOpts = (maxAgeSec: number) => ({
  path: "/",
  httpOnly: true,
  secure: isSecure(),
  sameSite: "lax" as const, // "lax" is required so the cookie survives the redirect back from the identity provider
  maxAge: maxAgeSec,
});

function createSession(req: FastifyRequest, reply: FastifyReply, userId: string) {
  const token = randomBytes(32).toString("base64url");
  const t = now();
  const maxHours = getSettings().sessionMaxHours;
  const expires = t + maxHours * 3600_000;
  db.prepare("INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at, user_agent, ip) VALUES (?,?,?,?,?,?,?)").run(
    sha256(token), userId, t, t, expires, String(req.headers["user-agent"] ?? "").slice(0, 300), req.ip,
  );
  reply.setCookie(sessionCookie(), token, cookieOpts(maxHours * 3600));
}

/** Loads the session (if any) for every request. */
export function loadSession(req: FastifyRequest) {
  const token = req.cookies[sessionCookie()];
  if (!token) return;
  const hash = sha256(token);
  const s = db.prepare("SELECT user_id, last_seen_at, expires_at FROM sessions WHERE id_hash = ?").get(hash) as
    | { user_id: string; last_seen_at: number; expires_at: number }
    | undefined;
  if (!s) return;
  const t = now();
  if (t > s.expires_at || t - s.last_seen_at > getSettings().sessionIdleMinutes * 60_000) {
    db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(hash);
    return;
  }
  const user = db.prepare("SELECT id, email, name, is_admin, disabled, quota_bytes, used_bytes FROM users WHERE id = ?").get(s.user_id) as User | undefined;
  if (!user || user.disabled) return;
  if (t - s.last_seen_at > 60_000) db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?").run(t, hash);
  req.user = user;
  req.sessionHash = hash;
}

export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  if (!req.user) return reply.code(401).send({ error: "Not signed in" });
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (!req.user) return reply.code(401).send({ error: "Not signed in" });
  if (!req.user.is_admin) return reply.code(403).send({ error: "Admins only" });
}

function asList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") return v.split(/[\s,]+/).filter(Boolean);
  return [];
}

export function authRoutes(app: FastifyInstance) {
  const redirectUri = () => `${getInstance().publicUrl}/auth/callback`;

  app.get("/auth/login", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    if (!ssoConfigured()) return loginError(reply, "Single sign-on has not been set up yet.");
    let cfg: oidc.Configuration;
    try {
      cfg = await getOidc();
    } catch (e) {
      req.log.warn({ err: e }, "OIDC discovery failed");
      return loginError(reply, "Can't reach the single sign-on provider. Check the SSO settings.");
    }
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    db.prepare("DELETE FROM oidc_states WHERE expires_at < ?").run(now());
    db.prepare("INSERT INTO oidc_states (state, code_verifier, nonce, expires_at) VALUES (?,?,?,?)").run(state, verifier, nonce, now() + 10 * 60_000);
    // Binds the login to this browser so nobody can log you in to their account (login CSRF).
    reply.setCookie(stateCookie(), state, cookieOpts(600));
    const url = oidc.buildAuthorizationUrl(cfg, {
      redirect_uri: redirectUri(),
      scope: getInstance().oidcScopes,
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    return reply.redirect(url.href);
  });

  app.get("/auth/callback", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const q = req.query as Record<string, string>;
    const state = q.state ?? "";
    const cookieState = req.cookies[stateCookie()];
    reply.clearCookie(stateCookie(), cookieOpts(0));
    const row = db.prepare("SELECT code_verifier, nonce, expires_at FROM oidc_states WHERE state = ?").get(state) as
      | { code_verifier: string; nonce: string; expires_at: number }
      | undefined;
    db.prepare("DELETE FROM oidc_states WHERE state = ?").run(state);
    if (!row || !cookieState || cookieState !== state || row.expires_at < now()) return loginError(reply, "Sign-in expired or was started in another browser. Please try again.");

    let claims: Record<string, any>;
    try {
      const cfg = await getOidc();
      const current = new URL(req.url, getInstance().publicUrl);
      const tokens = await oidc.authorizationCodeGrant(cfg, current, {
        pkceCodeVerifier: row.code_verifier,
        expectedState: state,
        expectedNonce: row.nonce,
        idTokenExpected: true,
      });
      claims = { ...tokens.claims()! };
      // Many providers only put email / groups in the userinfo response, not the ID token.
      const inst = getInstance();
      const needGroups = !!inst.oidcAdminGroup && !(inst.oidcGroupsClaim in claims);
      if ((!claims.email || needGroups) && tokens.access_token) {
        const info = await oidc.fetchUserInfo(cfg, tokens.access_token, String(claims.sub));
        for (const k of ["email", "email_verified", "name", "preferred_username", inst.oidcGroupsClaim]) {
          if (claims[k] === undefined && info[k] !== undefined) claims[k] = info[k];
        }
      }
    } catch (e) {
      req.log.warn({ err: e }, "OIDC callback failed");
      return loginError(reply, "Sign-in with your identity provider failed.");
    }

    const email = String(claims.email ?? "").toLowerCase();
    if (!email) return loginError(reply, "Your identity provider did not share an email address.");
    if (getInstance().requireVerifiedEmail && (claims.email_verified === false || claims.email_verified === "false")) {
      audit(null, "login.denied_unverified_email", email, req.ip);
      return loginError(reply, "Your SSO provider says your email address is not verified. Verify it in your provider, or an admin can turn off \"Only accept verified email addresses\" in the SSO settings.");
    }

    const settings = getSettings();
    const inst = getInstance();
    const issuer = String(claims.iss);
    const name = String(claims.name ?? claims.preferred_username ?? email);
    const groups = asList(claims[inst.oidcGroupsClaim]);
    const inAdminGroup = !!inst.oidcAdminGroup && groups.includes(inst.oidcAdminGroup);
    let user = db.prepare("SELECT id, disabled FROM users WHERE oidc_issuer = ? AND oidc_sub = ?").get(issuer, claims.sub) as
      | { id: string; disabled: number }
      | undefined;

    // ----- first-time setup: only the browser that entered the setup code may become the admin -----
    if (inst.setupStage === "sso" || inst.setupStage === "admin") {
      const claimed = inst.setupStage === "admin" && inst.setupClaimExpires > now() && matchesHash(req.cookies[SETUP_COOKIE], inst.setupClaimHash);
      if (!claimed) {
        audit(null, "login.denied_setup_in_progress", email, req.ip);
        return loginError(reply, "This server is still being set up. Only the person running the setup can sign in right now.");
      }
      reply.clearCookie(SETUP_COOKIE, cookieOpts(0));
      if (!user) {
        const id = randomUUID();
        db.prepare("INSERT INTO users (id, oidc_issuer, oidc_sub, email, name, is_admin, created_at) VALUES (?,?,?,?,?,1,?)").run(id, issuer, claims.sub, email, name, now());
        user = { id, disabled: 0 };
      }
      db.prepare("UPDATE users SET is_admin = 1, disabled = 0, email = ?, name = ? WHERE id = ?").run(email, name, user.id);
      updateInstance({ setupStage: "defaults", setupClaimHash: "", setupClaimExpires: 0 });
      audit(user.id, "setup.admin_claimed", email, req.ip);
    } else {
      const domain = email.split("@")[1] ?? "";
      if (settings.allowedEmailDomains.length && !settings.allowedEmailDomains.includes(domain)) {
        audit(null, "login.denied_domain", email, req.ip);
        return loginError(reply, "Your email domain is not allowed on this server.");
      }
      if (!user) {
        if (inst.setupStage !== "done" || (!settings.autoProvision && !inAdminGroup)) {
          audit(null, "login.denied_not_provisioned", email, req.ip);
          return loginError(reply, "You don't have an account on this server yet. Ask an administrator to enable sign-ups.");
        }
        const id = randomUUID();
        db.prepare("INSERT INTO users (id, oidc_issuer, oidc_sub, email, name, is_admin, created_at) VALUES (?,?,?,?,?,?,?)").run(
          id, issuer, claims.sub, email, name, inAdminGroup ? 1 : 0, now(),
        );
        audit(id, "user.created", email, req.ip);
        user = { id, disabled: 0 };
      } else {
        if (user.disabled) {
          audit(user.id, "login.denied_disabled", "", req.ip);
          return loginError(reply, "Your account has been disabled.");
        }
        // Once an SSO admin group is set it is authoritative: joining it grants admin, leaving it removes
        // admin, so taking someone out of the group in Authentik is enough. The last admin is never demoted.
        db.prepare(`UPDATE users SET email = ?, name = ?${inAdminGroup ? ", is_admin = 1" : ""} WHERE id = ?`).run(email, name, user.id);
        if (inst.oidcAdminGroup && !inAdminGroup) {
          const wasAdmin = (db.prepare("SELECT is_admin FROM users WHERE id = ?").get(user.id) as { is_admin: number }).is_admin === 1;
          const others = (db.prepare("SELECT COUNT(*) n FROM users WHERE is_admin = 1 AND disabled = 0 AND id != ?").get(user.id) as { n: number }).n;
          if (wasAdmin && others > 0) {
            db.prepare("UPDATE users SET is_admin = 0 WHERE id = ?").run(user.id);
            audit(user.id, "user.admin_removed_by_sso_group", inst.oidcAdminGroup, req.ip);
          }
        }
      }
    }
    db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(now(), user.id);
    linkSharesToUser(user.id, email);
    createSession(req, reply, user.id);
    audit(user.id, "login", "", req.ip);
    return reply.redirect("/");
  });

  app.post("/auth/logout", async (req, reply) => {
    if (req.sessionHash) db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(req.sessionHash);
    reply.clearCookie(sessionCookie(), cookieOpts(0));
    return { ok: true };
  });

  app.get("/api/sessions", { preHandler: requireUser }, async (req) => {
    const rows = db.prepare("SELECT id_hash, created_at, last_seen_at, user_agent, ip FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC").all(req.user!.id) as any[];
    return rows.map((r) => ({ id: r.id_hash.slice(0, 16), current: r.id_hash === req.sessionHash, createdAt: r.created_at, lastSeenAt: r.last_seen_at, userAgent: r.user_agent, ip: r.ip }));
  });

  app.post("/api/sessions/revoke-others", { preHandler: requireUser }, async (req) => {
    db.prepare("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?").run(req.user!.id, req.sessionHash);
    audit(req.user!.id, "sessions.revoke_others", "", req.ip);
    return { ok: true };
  });
}

function loginError(reply: FastifyReply, message: string) {
  return reply.redirect(`/?login_error=${encodeURIComponent(message)}`);
}

export function cleanupSessions() {
  db.prepare("DELETE FROM sessions WHERE expires_at < ? OR last_seen_at < ?").run(now(), now() - getSettings().sessionIdleMinutes * 60_000);
  db.prepare("DELETE FROM oidc_states WHERE expires_at < ?").run(now());
}
