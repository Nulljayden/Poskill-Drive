// Form sections shared by the first-run setup and the Admin page.
import { formatBytes, h, parseBytes, toast } from "../ui";

export interface SsoValues {
  publicUrl: string; behindProxy: boolean; oidcIssuer: string; oidcClientId: string; oidcClientSecret: string;
  oidcScopes: string; oidcAdminGroup: string; oidcGroupsClaim: string; requireVerifiedEmail: boolean;
}

export function ssoFields(initial: Partial<SsoValues> & { hasClientSecret?: boolean }) {
  const publicUrl = h("input", { type: "url", required: true, value: initial.publicUrl || location.origin, placeholder: "https://drive.example.com" });
  const callback = h("code", { class: "fp" });
  const updateCallback = () => (callback.textContent = `${publicUrl.value.replace(/\/+$/, "")}/auth/callback`);
  publicUrl.addEventListener("input", updateCallback);
  updateCallback();
  const behindProxy = h("input", { type: "checkbox", checked: initial.behindProxy ?? true });
  const issuer = h("input", { type: "url", required: true, value: initial.oidcIssuer ?? "", placeholder: "https://auth.example.com/application/o/poskill-drive/" });
  const clientId = h("input", { type: "text", required: true, value: initial.oidcClientId ?? "", autocomplete: "off" });
  const secret = h("input", { type: "password", autocomplete: "new-password", placeholder: initial.hasClientSecret ? "Saved — leave blank to keep" : "" });
  const scopes = h("input", { type: "text", value: initial.oidcScopes || "openid email profile" });
  const adminGroup = h("input", { type: "text", value: initial.oidcAdminGroup ?? "", placeholder: "Optional, e.g. drive-admins" });
  const groupsClaim = h("input", { type: "text", value: initial.oidcGroupsClaim || "groups" });
  const verified = h("input", { type: "checkbox", checked: initial.requireVerifiedEmail ?? true });

  const el = h("div", null,
    h("label", null, "Public address of this drive", publicUrl, h("span", { class: "hint" }, "The https:// address people type to reach it (through your reverse proxy).")),
    h("div", { class: "verify" },
      h("strong", null, "Register this redirect / callback URL in your SSO provider:"),
      h("div", { class: "row gap" }, callback, h("button", { type: "button", class: "btn", onclick: () => navigator.clipboard.writeText(callback.textContent!).then(() => toast("Copied")) }, "Copy"))),
    h("label", null, "SSO issuer URL", issuer, h("span", { class: "hint" }, "Authentik: https://auth…/application/o/<slug>/ · Keycloak: https://auth…/realms/<realm> · Google: https://accounts.google.com")),
    h("div", { class: "grid2" }, h("label", null, "Client ID", clientId), h("label", null, "Client secret", secret)),
    h("label", { class: "check" }, verified, "Only accept email addresses your SSO provider marks as verified"),
    h("p", { class: "hint" }, "Turn this off if sign-in says your email isn't verified and you control who has accounts in your SSO (e.g. self-hosted Authentik/Keycloak). Keep it on if users can set their own email in the provider without proving they own it."),
    h("details", null, h("summary", null, "Advanced"),
      h("label", null, "Scopes", scopes),
      h("div", { class: "grid2" },
        h("label", null, "SSO group that makes someone an admin", adminGroup),
        h("label", null, "Name of the groups claim", groupsClaim)),
      h("label", { class: "check" }, behindProxy, "Running behind a reverse proxy (recommended; uncheck only if the drive is exposed directly)")),
  );
  return {
    el,
    values: (): SsoValues => ({
      publicUrl: publicUrl.value.trim(), behindProxy: behindProxy.checked, oidcIssuer: issuer.value.trim(), oidcClientId: clientId.value.trim(),
      oidcClientSecret: secret.value, oidcScopes: scopes.value.trim(), oidcAdminGroup: adminGroup.value.trim(), oidcGroupsClaim: groupsClaim.value.trim(),
      requireVerifiedEmail: verified.checked,
    }),
  };
}

export interface LimitSettings {
  globalStorageBytes: number; defaultUserQuotaBytes: number; maxFileBytes: number; autoProvision: boolean;
  allowedEmailDomains: string[]; allowLinks: boolean; maxLinkDays: number; sessionIdleMinutes: number; sessionMaxHours: number;
}

export function limitFields(s: LimitSettings) {
  const sizeInput = (v: number) => h("input", { type: "text", value: v ? formatBytes(v).replace(".0 ", " ") : "0" });
  const global = sizeInput(s.globalStorageBytes);
  const quota = sizeInput(s.defaultUserQuotaBytes);
  const maxFile = sizeInput(s.maxFileBytes);
  const auto = h("input", { type: "checkbox", checked: s.autoProvision });
  const links = h("input", { type: "checkbox", checked: s.allowLinks });
  const linkDays = h("input", { type: "number", min: "0", value: String(s.maxLinkDays) });
  const domains = h("input", { type: "text", value: s.allowedEmailDomains.join(", "), placeholder: "Any domain" });
  const idle = h("input", { type: "number", min: "5", value: String(s.sessionIdleMinutes) });
  const maxH = h("input", { type: "number", min: "1", value: String(s.sessionMaxHours) });

  const el = h("div", null,
    h("div", { class: "grid3" },
      h("label", null, "Total storage limit (all users)", global, h("span", { class: "hint" }, "e.g. 2 TB · 0 = unlimited")),
      h("label", null, "Default per-user quota", quota, h("span", { class: "hint" }, "e.g. 50 GB · 0 = unlimited")),
      h("label", null, "Max file size", maxFile, h("span", { class: "hint" }, "e.g. 5 GB · 0 = unlimited"))),
    h("div", { class: "grid3" },
      h("label", null, "Allowed email domains", domains, h("span", { class: "hint" }, "Comma separated. Empty = anyone your SSO lets in")),
      h("label", null, "Max share link lifetime (days)", linkDays, h("span", { class: "hint" }, "0 = links may never expire")),
      h("div", null,
        h("label", { class: "check" }, auto, "Create accounts automatically on first SSO sign-in"),
        h("label", { class: "check" }, links, "Allow public share links"))),
    h("div", { class: "grid3" },
      h("label", null, "Sign out after inactivity (minutes)", idle),
      h("label", null, "Sign out after (hours) regardless", maxH)),
  );
  return {
    el,
    values(): LimitSettings | null {
      const g = parseBytes(global.value), q = parseBytes(quota.value), m = parseBytes(maxFile.value);
      if (g === null || q === null || m === null) { toast("Sizes look like: 500 MB, 50 GB, 2 TB (0 = unlimited)", "error"); return null; }
      return {
        globalStorageBytes: g, defaultUserQuotaBytes: q, maxFileBytes: m, autoProvision: auto.checked, allowLinks: links.checked,
        maxLinkDays: Number(linkDays.value) || 0, allowedEmailDomains: domains.value.split(/[\s,]+/).filter(Boolean),
        sessionIdleMinutes: Number(idle.value) || 120, sessionMaxHours: Number(maxH.value) || 168,
      };
    },
  };
}
