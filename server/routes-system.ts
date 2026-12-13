// Admin endpoints for the SSO directory connection and for app updates through TrueNAS.
import type { FastifyInstance } from "fastify";
import { audit } from "./db.ts";
import { requireAdmin } from "./auth.ts";
import { httpError } from "./access.ts";
import { getInstance, updateInstance } from "./instance.ts";
import { testDirectory } from "./directory.ts";
import { latestPublished, saveTrueNas, triggerUpdate, trueNasStatus, version } from "./updates.ts";

const limited = { rateLimit: { max: 10, timeWindow: "1 minute" } };

function directoryView() {
  const i = getInstance();
  return { provider: i.directoryProvider, url: i.directoryUrl, hasToken: !!i.directoryToken };
}

export function systemRoutes(app: FastifyInstance) {
  app.get("/api/admin/directory", { preHandler: requireAdmin }, async () => directoryView());

  app.put("/api/admin/directory", { preHandler: requireAdmin, config: limited }, async (req) => {
    const b = (req.body ?? {}) as any;
    const provider = String(b.provider ?? "none");
    if (!["none", "authentik", "keycloak"].includes(provider)) throw httpError(400, "Unknown directory type");
    const url = String(b.url ?? "").trim().replace(/\/+$/, "");
    if (url) {
      let u: URL;
      try { u = new URL(url); } catch { throw httpError(400, "The directory address isn't a valid URL"); }
      if (u.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(u.hostname)) throw httpError(400, "The directory address must use https://");
    }
    const before = getInstance();
    const token = b.token ? String(b.token).trim() : provider === before.directoryProvider ? before.directoryToken : "";
    if (provider === "authentik" && !token) throw httpError(400, "Authentik needs an API token.");
    updateInstance({ directoryProvider: provider as any, directoryUrl: url, directoryToken: provider === "none" ? "" : token });
    let message = "Directory search is off.";
    if (provider !== "none") {
      try {
        message = await testDirectory();
      } catch (e: any) {
        updateInstance({ directoryProvider: before.directoryProvider, directoryUrl: before.directoryUrl, directoryToken: before.directoryToken });
        throw httpError(400, `Not saved — the test failed: ${e.message}`);
      }
    }
    audit(req.user!.id, "admin.directory_changed", provider, req.ip);
    return { ...directoryView(), message };
  });

  app.get("/api/admin/updates", { preHandler: requireAdmin }, async (req) => {
    const force = (req.query as any)?.refresh === "1";
    const latest = await latestPublished(force);
    const current = version.revision;
    const available = !!latest.value?.revision && current !== "dev" && latest.value.revision !== current;
    return { version, latest: latest.value, checkError: latest.error ?? null, updateAvailable: available, truenas: trueNasStatus() };
  });

  app.put("/api/admin/truenas", { preHandler: requireAdmin, config: limited }, async (req) => {
    const b = (req.body ?? {}) as any;
    if (b.disconnect) {
      updateInstance({ truenasUrl: "", truenasApiKey: "", truenasCertSha256: "" });
      audit(req.user!.id, "admin.truenas_disconnected", "", req.ip);
      return { ok: true, truenas: trueNasStatus() };
    }
    const r = await saveTrueNas(b);
    if (r.ok) audit(req.user!.id, "admin.truenas_connected", String(b.url ?? ""), req.ip);
    return { ...r, truenas: trueNasStatus() };
  });

  app.post("/api/admin/update", { preHandler: requireAdmin, config: { rateLimit: { max: 3, timeWindow: "5 minutes" } } }, async (req) => {
    audit(req.user!.id, "admin.update_started", version.revision, req.ip);
    // TrueNAS replaces this container while the job runs, so the connection usually drops mid-call.
    // Start it, give it a moment to fail fast (bad key, unknown app), then answer.
    const job = triggerUpdate();
    const early = await Promise.race([job.then(() => "done", (e) => e), new Promise((r) => setTimeout(() => r("running"), 4000))]);
    if (early instanceof Error) throw (early as any).statusCode ? early : httpError(502, `TrueNAS couldn't start the update: ${early.message}`);
    job.catch(() => {});
    return { started: true };
  });
}
