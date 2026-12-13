// Admin page sections: SSO directory search, and app updates through TrueNAS.
import { api } from "../api";
import { clear, formatDate, h, icon, toast, confirmDialog } from "../ui";

export async function directorySection() {
  const d = await api.get("/api/admin/directory");
  const provider = h("select", null,
    h("option", { value: "none", selected: d.provider === "none" }, "Off — only find people who have signed in before"),
    h("option", { value: "authentik", selected: d.provider === "authentik" }, "Authentik"),
    h("option", { value: "keycloak", selected: d.provider === "keycloak" }, "Keycloak")) as HTMLSelectElement;
  const url = h("input", { type: "url", value: d.url, placeholder: "Optional — e.g. https://auth.example.com" }) as HTMLInputElement;
  const token = h("input", { type: "password", autocomplete: "new-password", placeholder: d.hasToken ? "Saved — leave blank to keep" : "" }) as HTMLInputElement;
  const tokenLabel = h("span", null);
  const help = h("div", { class: "hint" });
  const fields = h("div", null);
  const result = h("div", null);
  const sync = () => {
    fields.hidden = provider.value === "none";
    if (provider.value === "authentik") {
      tokenLabel.textContent = "API token";
      clear(help).append(
        "In Authentik: Directory → Tokens and App passwords → Create, intent “API Token”, for a user that can view users and groups ",
        "(e.g. a service account with the “Can view User” and “Can view Group” permissions). Address: leave blank to use your SSO issuer's server.");
    } else {
      tokenLabel.textContent = "Not used for Keycloak";
      clear(help).append(
        "In Keycloak: open this drive's client → Settings → turn on “Client authentication” and “Service accounts roles”. ",
        "Then Service accounts roles → Assign role → filter by clients → add realm-management “view-users”. ",
        "The drive signs in with its own client ID and secret. Address: leave blank to use your SSO issuer's server.");
    }
    token.disabled = provider.value === "keycloak";
  };
  provider.onchange = sync;
  sync();
  const btn = h("button", { class: "btn primary", type: "submit" }, "Test & save") as HTMLButtonElement;
  const form = h("form", {
    onsubmit: async (e: Event) => {
      e.preventDefault();
      btn.disabled = true; clear(result);
      try {
        const r = await api.put("/api/admin/directory", { provider: provider.value, url: url.value.trim(), token: token.value });
        token.value = "";
        result.append(h("div", { class: "alert subtle" }, r.message));
      } catch (err: any) { result.append(h("div", { class: "alert error" }, err.message)); }
      btn.disabled = false;
    },
  },
    h("p", { class: "hint" }, "Lets people find anyone in your SSO by name when sharing — including people who haven't signed in to the drive yet — and share with SSO groups. Only names, emails and group names are read; nothing is written to your SSO."),
    h("label", null, "Directory", provider),
    fields,
    result,
    h("div", { class: "actions" }, btn));
  fields.append(h("div", { class: "grid2" }, h("label", null, "Directory address", url), h("label", null, tokenLabel, token)), help);
  return h("section", { class: "card" }, h("h2", null, "SSO directory"), form);
}

export async function updatesSection() {
  const body = h("div", null);
  const section = h("section", { class: "card" }, h("h2", null, "Updates"), body);
  const render = async (refresh = false) => {
    let u: any;
    try { u = await api.get(`/api/admin/updates${refresh ? "?refresh=1" : ""}`); } catch (e: any) { clear(body).append(h("div", { class: "alert error" }, e.message)); return; }
    const short = (r: string) => (r && r !== "dev" ? r.slice(0, 7) : r || "unknown");
    clear(body);
    body.append(h("div", null,
      h("div", { class: "stats" },
        stat("Running", `${short(u.version.revision)}${u.version.builtAt ? " · " + formatDate(Date.parse(u.version.builtAt)) : ""}`),
        stat("Newest published", u.latest ? `${short(u.latest.revision)}${u.latest.createdAt ? " · " + formatDate(Date.parse(u.latest.createdAt)) : ""}` : "—")),
      u.checkError ? h("div", { class: "alert subtle" }, u.checkError) : null,
      u.updateAvailable ? h("div", { class: "alert" }, icon("download"), " An update is available.") : u.latest && !u.checkError ? h("p", { class: "hint" }, u.version.revision === "dev" ? "This is a development build, so it can't tell whether it's up to date." : "You're on the newest version.") : null,
      h("div", { class: "row gap" },
        h("button", { class: "btn", onclick: () => render(true) }, "Check again"),
        u.truenas.configured ? h("button", { class: `btn${u.updateAvailable ? " primary" : ""}`, onclick: () => runUpdate(u) }, icon("download"), "Update now") : null),
      h("h3", null, "TrueNAS connection"),
      trueNasForm(u.truenas, () => render()),
    ));
  };
  await render();
  return section;
}

async function runUpdate(u: any) {
  const ok = await confirmDialog("Update now?", "TrueNAS will download the newest image and restart Poskill Drive. Everyone is disconnected for about a minute; uploads in progress will stop. Files and settings are kept.", "Update and restart");
  if (!ok) return;
  try {
    await api.post("/api/admin/update");
  } catch (e: any) {
    // TrueNAS may stop this container before the answer arrives; that's expected.
    if (e.status && e.status !== 502 && e.status !== 504) return toast(e.message, "error");
  }
  const overlay = h("div", { class: "overlay" }, h("div", { class: "dialog" }, h("div", { class: "dialog-body" },
    h("h2", null, "Updating…"), h("p", null, "TrueNAS is downloading the new version and restarting the app. This page reloads by itself when it's back."))));
  document.body.appendChild(overlay);
  const before = u.version.revision;
  const started = Date.now();
  let wentDown = false;
  const poll = async () => {
    try {
      const r = await fetch("/healthz", { cache: "no-store" });
      if (r.ok) {
        const v = await api.get("/api/admin/updates").catch(() => null);
        if (v && (v.version.revision !== before || wentDown)) return location.reload();
      } else wentDown = true;
    } catch { wentDown = true; /* restarting */ }
    if (Date.now() - started > 10 * 60_000) {
      overlay.remove();
      return toast("The update is taking longer than expected. Check the app in TrueNAS.", "error");
    }
    setTimeout(poll, 4000);
  };
  setTimeout(poll, 8000);
}

function trueNasForm(t: any, done: () => void) {
  const url = h("input", { type: "url", required: true, value: t.url, placeholder: "https://192.168.1.10" }) as HTMLInputElement;
  const key = h("input", { type: "password", autocomplete: "new-password", placeholder: t.hasKey ? "Saved — leave blank to keep" : "" }) as HTMLInputElement;
  const app = h("input", { type: "text", value: t.appName || "poskill-drive" }) as HTMLInputElement;
  const result = h("div", null);
  const btn = h("button", { class: "btn primary", type: "submit" }, "Test & save") as HTMLButtonElement;
  const save = async (extra: Record<string, unknown> = {}) => {
    btn.disabled = true; clear(result);
    try {
      const r = await api.put("/api/admin/truenas", { url: url.value.trim(), apiKey: key.value, appName: app.value.trim(), ...extra });
      if (r.ok) { key.value = ""; toast("Connected to TrueNAS"); done(); }
      else if (r.untrusted) {
        result.append(h("div", { class: "verify warn" },
          h("strong", null, "TrueNAS uses a self-signed certificate"),
          h("p", { class: "hint" }, "To be sure you're talking to your NAS and not something pretending to be it, compare this fingerprint with the one in TrueNAS (Credentials → Certificates → your certificate → View). Trust it only if they match."),
          h("code", { class: "fp" }, r.fingerprint),
          h("div", { class: "row gap" }, h("button", { type: "button", class: "btn primary", onclick: () => save({ trustCertSha256: r.fingerprint }) }, "They match — trust this certificate"))));
      }
    } catch (err: any) { result.append(h("div", { class: "alert error" }, err.message)); }
    btn.disabled = false;
  };
  return h("form", { onsubmit: (e: Event) => { e.preventDefault(); save(); } },
    h("p", { class: "hint" }, t.configured ? `Connected to ${t.url}${t.certPinned ? " (trusted certificate pinned)" : ""}.` : "Connect TrueNAS so you can update with one click."),
    h("details", { open: !t.configured }, h("summary", null, "How to set this up safely"),
      h("ol", { class: "hint" },
        h("li", null, "In TrueNAS: Credentials → Users → Add a new user (e.g. “drive-updater”), no home directory, no shell, no SMB."),
        h("li", null, "Credentials → Groups → Privileges → Add a privilege with only the “Apps Write” role (APPS_WRITE) and add that user's group. Don't use your main admin account."),
        h("li", null, "Open the top-right user menu → API Keys → Add. Pick the new user as the key's user, then copy the key."),
        h("li", null, "Use the https:// address of TrueNAS. TrueNAS automatically revokes a key that is ever sent over plain http."))),
    h("label", null, "TrueNAS address", url),
    h("div", { class: "grid2" }, h("label", null, "API key", key), h("label", null, "App name in TrueNAS", app)),
    result,
    h("div", { class: "actions" },
      t.configured ? h("button", { type: "button", class: "btn", onclick: async () => { await api.put("/api/admin/truenas", { disconnect: true }); done(); } }, "Disconnect") : null,
      btn));
}

function stat(label: string, value: string) {
  return h("div", { class: "stat" }, h("div", { class: "stat-value" }, value), h("div", { class: "stat-label" }, label));
}
