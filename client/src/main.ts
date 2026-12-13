import { api, ApiError, type Me } from "./api";
import * as c from "./crypto";
import { Drive } from "./drive";
import { clear, formatBytes, h, icon, toast } from "./ui";
import { loginView, setupView, signOut, unlockView } from "./views/auth";
import { filesView } from "./views/files";
import { settingsView } from "./views/settings";
import { adminView } from "./views/admin";
import { publicView } from "./views/public";
import { setupAdminView, setupDefaultsView, setupSsoView, type SetupStatus } from "./views/setup";

const root = document.getElementById("app")!;
let me: Me;
let drive: Drive;
let main: HTMLElement;
let meter: HTMLElement;

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
window.addEventListener("poskill:signed-out", () => { if (drive) location.reload(); });

async function boot() {
  if (location.pathname.startsWith("/s/")) return publicView(root);
  let setup: SetupStatus;
  try {
    setup = await api.get<SetupStatus>("/api/setup/status");
    if (setup.stage === "sso") return setupSsoView(root, setup);
    if (setup.stage === "admin") return setupAdminView(root, setup);
    me = await api.get<Me>("/api/me");
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return loginView(root);
    clear(root);
    root.appendChild(h("div", { class: "auth-wrap" }, h("div", { class: "auth-card" }, h("div", { class: "alert error" }, "Can't reach the server. Check your connection and try again."), h("button", { class: "btn block", onclick: () => location.reload() }, "Retry"))));
    return;
  }
  if (setup.stage === "defaults" && me.isAdmin) return setupDefaultsView(root, me, () => boot());
  if (!me.hasKeys) return setupView(root, me, (v) => start(v));
  const keys = await api.get<c.StoredKeys>("/api/keys");
  if (localStorage.getItem("poskill:remember")) {
    const v = await c.unlockFromDevice(me.id, keys);
    if (v) return start(v);
  }
  unlockView(root, me, keys, async (v, remember) => {
    if (remember) { await c.rememberDevice(v); localStorage.setItem("poskill:remember", "1"); }
    start(v);
  });
}

function start(vault: c.Vault) {
  drive = new Drive(vault);
  clear(root);
  meter = h("div", { class: "meter" });
  main = h("main", { class: "content", id: "main" });
  const nav = (href: string, ic: string, label: string) => h("a", { class: "nav-item", href, "data-route": href }, icon(ic), h("span", null, label));
  root.append(
    h("header", { class: "topbar" },
      h("a", { class: "brand", href: "#/" }, icon("drive", "icon brand-icon"), h("span", null, "Poskill Drive")),
      h("span", { class: "e2e", title: "Files are encrypted on your device before upload" }, icon("lock"), h("span", { class: "label" }, "End-to-end encrypted")),
      h("button", { class: "icon-btn", "aria-label": "Sign out", title: "Sign out", onclick: signOut }, icon("logout"))),
    h("div", { class: "layout" },
      h("nav", { class: "sidebar", "aria-label": "Main" },
        nav("#/", "drive", "My Drive"),
        nav("#/shared", "users", "Shared"),
        nav("#/settings", "settings", "Settings"),
        me.isAdmin ? nav("#/admin", "shield", "Admin") : null,
        meter),
      main),
  );
  renderMeter();
  window.onhashchange = route;
  route();
  // Finish shares that were waiting for someone to set up their account. The server can't do this:
  // it never has the keys, so it needs the browser of someone who already has access.
  const warned = new Set<string>();
  const finish = async () => {
    try {
      const r = await drive.completePending();
      r.skipped = r.skipped.filter((e) => !warned.has(e));
      r.skipped.forEach((e) => warned.add(e));
      if (r.skipped.length) toast(`Not shared with ${r.skipped.join(", ")}: their security code changed. Confirm with them, then share again.`, "error");
    } catch { /* offline or signed out; try again later */ }
  };
  setTimeout(finish, 1500);
  setInterval(finish, 2 * 60_000);
}

async function refreshMe() {
  me = await api.get<Me>("/api/me");
  renderMeter();
}

function renderMeter() {
  clear(meter);
  const pct = me.quotaBytes ? Math.min(100, (me.usedBytes / me.quotaBytes) * 100) : 0;
  const fill = h("div", { class: `bar-fill p${Math.round(pct / 5) * 5}${pct > 90 ? " error" : ""}` });
  meter.append(h("div", { class: "bar" }, fill), h("div", { class: "file-sub" }, `${formatBytes(me.usedBytes)} of ${me.quotaBytes ? formatBytes(me.quotaBytes) : "unlimited"}`));
}

async function route() {
  const hash = location.hash || "#/";
  document.querySelectorAll(".nav-item").forEach((a) => {
    const r = a.getAttribute("data-route")!;
    a.classList.toggle("active", r === "#/" ? hash === "#/" || hash.startsWith("#/f/") : hash.startsWith(r));
  });
  main.ondragover = main.ondrop = null;
  try {
    if (hash.startsWith("#/f/")) await filesView(main, { drive, me, refreshMe }, hash.slice(4));
    else if (hash === "#/shared") await filesView(main, { drive, me, refreshMe }, "shared");
    else if (hash === "#/settings") await settingsView(main, me, drive.vault);
    else if (hash === "#/admin" && me.isAdmin) await adminView(main, me);
    else await filesView(main, { drive, me, refreshMe }, null);
  } catch (e: any) {
    toast(e.message, "error");
  }
  main.focus({ preventScroll: true });
}

boot();
