import { api, type Me } from "../api";
import * as c from "../crypto";
import { clear, confirmDialog, formatBytes, formatDate, h, icon, modal, toast } from "../ui";
import { passphraseStrength, signOut } from "./auth";

export async function settingsView(main: HTMLElement, me: Me, vault: c.Vault) {
  clear(main);
  const fp = await c.fingerprint(vault.publicKey);
  const pct = me.quotaBytes ? Math.min(100, (me.usedBytes / me.quotaBytes) * 100) : 0;
  const sessions = h("ul", { class: "people" });
  const deviceRemembered = !!localStorage.getItem("poskill:remember");

  main.append(
    h("h1", null, "Settings"),
    section("Account",
      h("p", null, h("strong", null, me.name), h("br"), h("span", { class: "muted" }, me.email)),
      h("p", null, `Storage: ${formatBytes(me.usedBytes)} used of ${me.quotaBytes ? formatBytes(me.quotaBytes) : "unlimited"}`, me.quotaBytes ? ` (${pct.toFixed(1)}%)` : ""),
    ),
    section("Your security code",
      h("p", { class: "muted" }, "People who share files with you see this code. Read it to them (in person or on a call) so they can be sure files they share reach you and nobody else."),
      h("code", { class: "fp big" }, fp),
    ),
    section("Encryption",
      h("div", { class: "row gap wrap" },
        h("button", { class: "btn", onclick: () => changePass(vault) }, "Change passphrase"),
        h("button", { class: "btn", onclick: () => newRecovery(vault) }, "Create new recovery key")),
      h("p", { class: "muted" }, deviceRemembered ? "This device stays unlocked between visits." : "This device asks for your passphrase each visit."),
      deviceRemembered ? h("button", { class: "btn", onclick: async () => { await c.forgetDevice(); localStorage.removeItem("poskill:remember"); toast("This device will ask for your passphrase next time."); settingsView(main, me, vault); } }, "Stop keeping this device unlocked") : null,
    ),
    section("Signed-in devices", sessions,
      h("div", { class: "row gap wrap" },
        h("button", { class: "btn", onclick: async () => { await api.post("/api/sessions/revoke-others"); toast("Signed out of all other devices"); loadSessions(); } }, "Sign out everywhere else"),
        h("button", { class: "btn danger", onclick: signOut }, icon("logout"), "Sign out"))),
  );

  async function loadSessions() {
    const list = await api.get<any[]>("/api/sessions");
    clear(sessions);
    for (const s of list) sessions.appendChild(h("li", null, h("span", null, h("strong", null, describeUA(s.userAgent), s.current ? " (this device)" : ""), h("span", { class: "file-sub" }, `Last active ${formatDate(s.lastSeenAt)} · ${s.ip}`))));
  }
  loadSessions();
}

function section(title: string, ...children: any[]) {
  return h("section", { class: "card" }, h("h2", null, title), ...children);
}

function describeUA(ua: string) {
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Unknown";
  const br = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return `${br} on ${os}`;
}

function changePass(vault: c.Vault) {
  const p1 = h("input", { type: "password", autocomplete: "new-password", required: true });
  const p2 = h("input", { type: "password", autocomplete: "new-password", required: true });
  const close = modal("Change passphrase", h("form", {
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const s = passphraseStrength(p1.value);
      if (!s.ok) return toast(s.hint, "error");
      if (p1.value !== p2.value) return toast("The passphrases don't match.", "error");
      try { await api.patch("/api/keys", await c.changePassphrase(vault, p1.value)); close(); toast("Passphrase changed"); } catch (err: any) { toast(err.message, "error"); }
    },
  }, h("label", null, "New passphrase", p1), h("label", null, "Repeat new passphrase", p2), h("div", { class: "actions" }, h("button", { class: "btn primary", type: "submit" }, "Change"))));
}

async function newRecovery(vault: c.Vault) {
  if (!(await confirmDialog("New recovery key", "Your old recovery key will stop working. Continue?", "Create new key"))) return;
  const r = await c.newRecoveryKey(vault);
  await api.patch("/api/keys", r.payload);
  modal("Your new recovery key", [
    h("p", null, "Save this somewhere safe and offline. It will not be shown again."),
    h("div", { class: "recovery" }, r.recoveryKey),
    h("button", { class: "btn", onclick: () => navigator.clipboard.writeText(r.recoveryKey).then(() => toast("Copied")) }, "Copy"),
  ]);
}
