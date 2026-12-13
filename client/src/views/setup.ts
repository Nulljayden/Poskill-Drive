// First-run setup: (1) setup code + SSO, (2) admin signs in with SSO, (3) default limits.
import { api, type Me } from "../api";
import { clear, h, icon, toast } from "../ui";
import { limitFields, ssoFields } from "./forms";

export interface SetupStatus { stage: "sso" | "admin" | "defaults" | "done"; claimed: boolean; sso: any }

function shell(root: HTMLElement, step: number, ...children: any[]) {
  clear(root);
  root.appendChild(h("div", { class: "auth-wrap" }, h("div", { class: "auth-card wide" },
    h("div", { class: "brand big" }, icon("drive", "icon brand-icon"), h("span", null, "Poskill Drive setup")),
    h("ol", { class: "steps" }, ["Connect SSO", "Create admin", "Default settings"].map((t, i) => h("li", { class: i + 1 === step ? "current" : i + 1 < step ? "done" : "" }, t))),
    ...children)));
}

export function setupSsoView(root: HTMLElement, status: SetupStatus, fixing = false) {
  const code = h("input", { type: "text", autocomplete: "off", spellcheck: false, placeholder: "XXXX-XXXX-XXXX-XXXX-XXXX", required: !status.claimed });
  const sso = ssoFields(status.sso ?? {});
  const btn = h("button", { class: "btn primary block", type: "submit" }, "Test connection & continue");
  shell(root, 1,
    h("h1", null, fixing ? "Change SSO settings" : "Welcome"),
    fixing ? null : h("p", null, "Let's connect this drive to your single sign-on provider. In your provider, create an OpenID Connect application (confidential client) first."),
    h("form", {
      onsubmit: async (e: Event) => {
        e.preventDefault();
        btn.disabled = true; btn.textContent = "Testing connection…";
        try {
          await api.post("/api/setup/sso", { setupCode: code.value, ...sso.values() });
          location.href = "/"; // reload with the new settings
        } catch (err: any) {
          toast(err.message, "error");
          btn.disabled = false; btn.textContent = "Test connection & continue";
        }
      },
    },
      status.claimed ? null : h("label", null, "Setup code", code,
        h("span", { class: "hint" }, "Printed in the server's logs when it starts (TrueNAS: Apps → poskill-drive → Workloads → View logs). This proves you control the server.")),
      sso.el, btn),
  );
  (status.claimed ? root.querySelector("input[type=url]") as HTMLInputElement : code).focus();
}

export function setupAdminView(root: HTMLElement, status: SetupStatus) {
  const err = new URLSearchParams(location.search).get("login_error");
  if (err) history.replaceState(null, "", "/");
  if (!status.claimed) {
    shell(root, 2,
      h("h1", null, "Setup in progress"),
      h("p", null, "Single sign-on has been configured from another browser, and the admin account hasn't been created yet."),
      err ? h("div", { class: "alert error" }, err) : null,
      h("p", { class: "muted" }, "If that was you, continue here by entering the setup code again."),
      h("button", { class: "btn primary block", onclick: () => setupSsoView(root, status, true) }, "Enter setup code"));
    return;
  }
  shell(root, 2,
    h("h1", null, "Create the admin account"),
    h("p", null, "Sign in with your SSO account. That account becomes this drive's administrator."),
    err ? h("div", { class: "alert error" }, err) : null,
    h("a", { class: "btn primary block", href: "/auth/login" }, "Sign in with SSO"),
    h("p", { class: "muted small" }, "Sign-in failing? Check the callback URL, client ID and secret in your provider, then ",
      h("button", { class: "link-btn", onclick: () => setupSsoView(root, status, true) }, "change the SSO settings"), "."));
}

export async function setupDefaultsView(root: HTMLElement, me: Me, done: () => void) {
  const { settings } = await api.get("/api/admin/overview");
  const limits = limitFields(settings);
  const btn = h("button", { class: "btn primary block", type: "submit" }, "Finish setup");
  shell(root, 3,
    h("h1", null, `Hi ${me.name}, choose the defaults`),
    h("p", null, "You can change all of these later in the Admin page."),
    h("form", {
      onsubmit: async (e: Event) => {
        e.preventDefault();
        const v = limits.values();
        if (!v) return;
        btn.disabled = true;
        try { await api.put("/api/setup/defaults", v); done(); } catch (err: any) { toast(err.message, "error"); btn.disabled = false; }
      },
    }, limits.el, btn));
}
