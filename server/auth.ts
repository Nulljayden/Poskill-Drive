import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as oidc from "openid-client";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { config } from "./config.ts";
import { audit, db, now } from "./db.ts";
import { getSettings } from "./settings.ts";

export const SESSION_COOKIE = config.secureCookies ? "__Host-sid" : "sid";
const STATE_COOKIE = config.secureCookies ? "__Host-oidc" : "oidc";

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
async function getOidc(): Promise<oidc.Configuration> {
  if (oidcConfig) return oidcConfig;
  if (!config.oidc.issuer || !config.oidc.clientId) throw new Error("SSO is not configured (OIDC_ISSUER / OIDC_CLIENT_ID).");
  const opts = config.oidc.allowInsecure ? { execute: [oidc.allowInsecureRequests] } : undefined;
  oidcConfig = await oidc.discovery(new URL(config.oidc.issuer), config.oidc.clientId, config.oidc.clientSecret || undefined, undefined, opts);
  return oidcConfig;
}

const cookieOpts = (maxAgeSec: number) => ({
  path: "/",
  httpOnly: true,
  secure: config.secureCookies,
  sameSite: "lax" as const, // "lax" is required so the cookie survives the redirect back from the identity provider
  maxAge: maxAgeSec,
});

function createSession(req: FastifyRequest, reply: FastifyReply, userId: string) {
  const token = randomBytes(32).toString("base64url");
  const t = now();
  const expires = t + config.session.absoluteHours * 3600_000;
  db.prepare("INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at, user_agent, ip) VALUES (?,?,?,?,?,?,?)").run(
    sha256(token), userId, t, t, expires, String(req.headers["user-agent"] ?? "").slice(0, 300), req.ip,
  );
  reply.setCookie(SESSION_COOKIE, token, cookieOpts(config.session.absoluteHours * 3600));
}

/** Loads the session (if any) for every request. */
export function loadSession(req: FastifyRequest) {
  const token = req.cookies[SESSION_COOKIE];
  if (!token) return;
  const hash = sha256(token);
  const s = db.prepare("SELECT user_id, last_seen_at, expires_at FROM sessions WHERE id_hash = ?").get(hash) as
    | { user_id: string; last_seen_at: number; expires_at: number }
    | undefined;
  if (!s) return;
  const t = now();
  if (t > s.expires_at || t - s.last_seen_at > config.session.idleMinutes * 60_000) {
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
  const redirectUri = `${config.publicUrl}/auth/callback`;

  app.get("/auth/login", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const cfg = await getOidc();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    db.prepare("DELETE FROM oidc_states WHERE expires_at < ?").run(now());
    db.prepare("INSERT INTO oidc_states (state, code_verifier, nonce, expires_at) VALUES (?,?,?,?)").run(state, verifier, nonce, now() + 10 * 60_000);
    // Binds the login to this browser so nobody can log you in to their account (login CSRF).
    reply.setCookie(STATE_COOKIE, state, cookieOpts(600));
    const url = oidc.buildAuthorizationUrl(cfg, {
      redirect_uri: redirectUri,
      scope: config.oidc.scopes,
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
    const cookieState = req.cookies[STATE_COOKIE];
    reply.clearCookie(STATE_COOKIE, cookieOpts(0));
    const row = db.prepare("SELECT code_verifier, nonce, expires_at FROM oidc_states WHERE state = ?").get(state) as
      | { code_verifier: string; nonce: string; expires_at: number }
      | undefined;
    db.prepare("DELETE FROM oidc_states WHERE state = ?").run(state);
    if (!row || !cookieState || cookieState !== state || row.expires_at < now()) return loginError(reply, "Sign-in expired or was started in another browser. Please try again.");

    let claims: Record<string, any>;
    try {
      const cfg = await getOidc();
      const current = new URL(req.url, config.publicUrl);
      const tokens = await oidc.authorizationCodeGrant(cfg, current, {
        pkceCodeVerifier: row.code_verifier,
        expectedState: state,
        expectedNonce: row.nonce,
        idTokenExpected: true,
      });
      claims = { ...tokens.claims()! };
      // Many providers only put email / groups in the userinfo response, not the ID token.
      const needGroups = !!config.oidc.adminGroup && !(config.oidc.groupsClaim in claims);
      if ((!claims.email || needGroups) && tokens.access_token) {
        const info = await oidc.fetchUserInfo(cfg, tokens.access_token, String(claims.sub));
        for (const k of ["email", "email_verified", "name", "preferred_username", config.oidc.groupsClaim]) {
          if (claims[k] === undefined && info[k] !== undefined) claims[k] = info[k];
        }
      }
    } catch (e) {
      req.log.warn({ err: e }, "OIDC callback failed");
      return loginError(reply, "Sign-in with your identity provider failed.");
    }

    const email = String(claims.email ?? "").toLowerCase();
    if (!email) return loginError(reply, "Your identity provider did not share an email address.");
    if (config.oidc.requireVerifiedEmail && claims.email_verified === false) return loginError(reply, "Your email address is not verified with your identity provider.");

    const settings = getSettings();
    const domain = email.split("@")[1] ?? "";
    if (settings.allowedEmailDomains.length && !settings.allowedEmailDomains.includes(domain)) {
      audit(null, "login.denied_domain", email, req.ip);
      return loginError(reply, "Your email domain is not allowed on this server.");
    }

    const issuer = String(claims.iss);
    const groups = asList(claims[config.oidc.groupsClaim]);
    const isAdmin = config.adminEmails.includes(email) || (!!config.oidc.adminGroup && groups.includes(config.oidc.adminGroup));
    const name = String(claims.name ?? claims.preferred_username ?? email);

    let user = db.prepare("SELECT id, disabled FROM users WHERE oidc_issuer = ? AND oidc_sub = ?").get(issuer, claims.sub) as
      | { id: string; disabled: number }
      | undefined;
    if (!user) {
      // First user ever becomes an admin if no admins are configured, so the server can be set up.
      const noUsers = (db.prepare("SELECT COUNT(*) AS c FROM users").get() as { c: number }).c === 0;
      const bootstrapAdmin = noUsers && config.adminEmails.length === 0 && !config.oidc.adminGroup;
      if (!settings.autoProvision && !bootstrapAdmin && !isAdmin) {
        audit(null, "login.denied_not_provisioned", email, req.ip);
        return loginError(reply, "You don't have an account on this server yet. Ask an administrator to enable sign-ups.");
      }
      const id = randomUUID();
      db.prepare("INSERT INTO users (id, oidc_issuer, oidc_sub, email, name, is_admin, created_at) VALUES (?,?,?,?,?,?,?)").run(
        id, issuer, claims.sub, email, name, isAdmin || bootstrapAdmin ? 1 : 0, now(),
      );
      audit(id, "user.created", email, req.ip);
      user = { id, disabled: 0 };
    } else {
      if (user.disabled) {
        audit(user.id, "login.denied_disabled", "", req.ip);
        return loginError(reply, "Your account has been disabled.");
      }
      // Admin status follows the identity provider / ADMIN_EMAILS when those are configured.
      const managed = config.adminEmails.length > 0 || !!config.oidc.adminGroup;
      db.prepare(`UPDATE users SET email = ?, name = ?, ${managed ? "is_admin = ?," : ""} last_login_at = ? WHERE id = ?`).run(
        ...(managed ? [email, name, isAdmin ? 1 : 0, now(), user.id] : [email, name, now(), user.id]),
      );
    }
    db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(now(), user.id);
    createSession(req, reply, user.id);
    audit(user.id, "login", "", req.ip);
    return reply.redirect("/");
  });

  app.post("/auth/logout", async (req, reply) => {
    if (req.sessionHash) db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(req.sessionHash);
    reply.clearCookie(SESSION_COOKIE, cookieOpts(0));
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
  db.prepare("DELETE FROM sessions WHERE expires_at < ? OR last_seen_at < ?").run(now(), now() - config.session.idleMinutes * 60_000);
  db.prepare("DELETE FROM oidc_states WHERE expires_at < ?").run(now());
}
