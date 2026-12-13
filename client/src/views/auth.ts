import { api, type Me } from "../api";
import * as c from "../crypto";
import { clear, h, icon, toast } from "../ui";

function card(...children: any[]) {
  return h("div", { class: "auth-wrap" }, h("div", { class: "auth-card" },
    h("div", { class: "brand big" }, icon("drive", "icon brand-icon"), h("span", null, "Poskill Drive")), ...children));
}

export function loginView(root: HTMLElement) {
  clear(root);
  const err = new URLSearchParams(location.search).get("login_error");
  if (err) history.replaceState(null, "", "/");
  root.appendChild(card(
    h("p", { class: "muted" }, "Private, end-to-end encrypted storage. Only you can open your files."),
    err ? h("div", { class: "alert error" }, err) : null,
    h("a", { class: "btn primary block", href: "/auth/login" }, "Sign in with SSO"),
  ));
}

export function passphraseStrength(p: string): { ok: boolean; hint: string } {
  if (p.length < 12) return { ok: false, hint: "Use at least 12 characters. A few random words works well." };
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;
  if (p.length < 16 && classes < 3) return { ok: false, hint: "Make it longer, or mix in numbers and symbols." };
  if (/^(.)\1+$/.test(p) || /password|123456|qwerty/i.test(p)) return { ok: false, hint: "Too easy to guess." };
  return { ok: true, hint: "Good passphrase." };
}

/** First sign-in: create the encryption keys. */
export function setupView(root: HTMLElement, me: Me, done: (v: c.Vault) => void) {
  clear(root);
  const pass = h("input", { type: "password", autocomplete: "new-password", required: true, minlength: "12" });
  const pass2 = h("input", { type: "password", autocomplete: "new-password", required: true });
  const hint = h("div", { class: "hint" }, "Use at least 12 characters. A few random words works well.");
  const btn = h("button", { class: "btn primary block", type: "submit" }, "Create my encrypted drive");
  pass.addEventListener("input", () => { const s = passphraseStrength(pass.value); hint.textContent = s.hint; hint.className = `hint ${s.ok ? "good" : ""}`; });
  const form = h("form", {
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const s = passphraseStrength(pass.value);
      if (!s.ok) return toast(s.hint, "error");
      if (pass.value !== pass2.value) return toast("The passphrases don't match.", "error");
      btn.disabled = true; btn.textContent = "Creating keys…";
      try {
        const res = await c.createVault(me.id, pass.value);
        showRecovery(root, res.recoveryKey, async () => {
          await api.post("/api/keys", res.payload);
          done(res.vault);
        });
      } catch (err: any) {
        toast(err.message, "error");
        btn.disabled = false; btn.textContent = "Create my encrypted drive";
      }
    },
  },
    h("label", null, "Vault passphrase", pass), hint,
    h("label", null, "Repeat passphrase", pass2),
    btn,
  );
  root.appendChild(card(
    h("h1", null, `Welcome, ${me.name}`),
    h("p", null, "Choose a vault passphrase. It encrypts your files on this device before they are uploaded."),
    h("div", { class: "alert" }, icon("shield"), h("div", null,
      h("strong", null, "This is separate from your SSO password. "),
      "Nobody — not even the server administrator — can see it or reset it. If you lose both it and your recovery key, your files cannot be recovered.")),
    form,
  ));
  pass.focus();
}

export function showRecovery(root: HTMLElement, recoveryKey: string, onConfirm: () => Promise<void>, title = "Save your recovery key") {
  clear(root);
  const check = h("input", { type: "checkbox" });
  const btn = h("button", { class: "btn primary block", disabled: true }, "Continue");
  check.addEventListener("change", () => (btn.disabled = !check.checked));
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try { await onConfirm(); } catch (e: any) { toast(e.message, "error"); btn.disabled = false; }
  });
  const download = () => {
    const blob = new Blob([`Poskill Drive recovery key\n${location.origin}\n\n${recoveryKey}\n\nKeep this somewhere safe and offline. It can unlock your drive if you forget your passphrase.\n`], { type: "text/plain" });
    const a = h("a", { href: URL.createObjectURL(blob), download: "poskill-drive-recovery-key.txt" });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  };
  root.appendChild(card(
    h("h1", null, title),
    h("p", null, "If you forget your passphrase, this key is the only way back into your files. Write it down or store it in a password manager. It will not be shown again."),
    h("div", { class: "recovery", "aria-label": "Recovery key" }, recoveryKey),
    h("div", { class: "row gap" },
      h("button", { class: "btn", onclick: () => navigator.clipboard.writeText(recoveryKey).then(() => toast("Copied")) }, "Copy"),
      h("button", { class: "btn", onclick: download }, "Download .txt")),
    h("label", { class: "check" }, check, "I have saved my recovery key somewhere safe"),
    btn,
  ));
}

export function unlockView(root: HTMLElement, me: Me, keys: c.StoredKeys, done: (v: c.Vault, remember: boolean) => void) {
  clear(root);
  let mode: "pass" | "recovery" = "pass";
  const input = h("input", { type: "password", autocomplete: "current-password", required: true });
  const label = h("span", null, "Vault passphrase");
  const remember = h("input", { type: "checkbox" });
  const btn = h("button", { class: "btn primary block", type: "submit" }, "Unlock");
  const toggle = h("button", { type: "button", class: "link-btn" }, "Forgot your passphrase? Use your recovery key");
  const rememberRow = h("label", { class: "check" }, remember, "Stay unlocked on this device");
  toggle.addEventListener("click", () => {
    mode = mode === "pass" ? "recovery" : "pass";
    label.textContent = mode === "pass" ? "Vault passphrase" : "Recovery key";
    input.type = mode === "pass" ? "password" : "text";
    input.autocomplete = mode === "pass" ? "current-password" : "off";
    toggle.textContent = mode === "pass" ? "Forgot your passphrase? Use your recovery key" : "Use my passphrase instead";
    input.value = "";
    input.focus();
  });
  const form = h("form", {
    onsubmit: async (e: Event) => {
      e.preventDefault();
      btn.disabled = true; btn.textContent = "Unlocking…";
      try {
        const v = mode === "pass" ? await c.unlockWithPassphrase(me.id, keys, input.value) : await c.unlockWithRecovery(me.id, keys, input.value);
        if (mode === "recovery") return resetPassphrase(root, v, () => done(v, remember.checked));
        done(v, remember.checked);
      } catch (err: any) {
        toast(err.message, "error");
        btn.disabled = false; btn.textContent = "Unlock";
        input.select();
      }
    },
  }, h("label", null, label, input), rememberRow, btn, toggle);
  root.appendChild(card(
    h("p", { class: "muted" }, "Signed in as ", h("strong", null, me.email)),
    h("h1", null, icon("lock"), " Unlock your drive"),
    form,
    h("button", { class: "link-btn", onclick: signOut }, "Sign out"),
  ));
  input.focus();
}

function resetPassphrase(root: HTMLElement, v: c.Vault, done: () => void) {
  clear(root);
  const pass = h("input", { type: "password", autocomplete: "new-password", required: true });
  const pass2 = h("input", { type: "password", autocomplete: "new-password", required: true });
  const form = h("form", {
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const s = passphraseStrength(pass.value);
      if (!s.ok) return toast(s.hint, "error");
      if (pass.value !== pass2.value) return toast("The passphrases don't match.", "error");
      await api.patch("/api/keys", await c.changePassphrase(v, pass.value));
      // The old recovery key was just used; issue a fresh one.
      const rec = await c.newRecoveryKey(v);
      showRecovery(root, rec.recoveryKey, async () => { await api.patch("/api/keys", rec.payload); done(); }, "Your new recovery key");
    },
  }, h("label", null, "New passphrase", pass), h("label", null, "Repeat new passphrase", pass2), h("button", { class: "btn primary block", type: "submit" }, "Set new passphrase"));
  root.appendChild(card(h("h1", null, "Choose a new passphrase"), form));
}

export async function signOut() {
  await c.forgetDevice();
  await api.post("/auth/logout").catch(() => {});
  location.href = "/";
}
