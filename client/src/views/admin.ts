import { api, type Me } from "../api";
import { clear, confirmDialog, formatBytes, formatDate, h, parseBytes, promptDialog, toast } from "../ui";

export async function adminView(main: HTMLElement, me: Me) {
  clear(main);
  const [ov, users, log] = await Promise.all([api.get("/api/admin/overview"), api.get<any[]>("/api/admin/users"), api.get<any[]>("/api/admin/audit")]);
  const s = ov.settings;
  const reload = () => adminView(main, me);

  const sizeInput = (v: number) => h("input", { type: "text", value: v ? formatBytes(v).replace(".0 ", " ") : "0", inputmode: "text" });
  const global = sizeInput(s.globalStorageBytes);
  const quota = sizeInput(s.defaultUserQuotaBytes);
  const maxFile = sizeInput(s.maxFileBytes);
  const auto = h("input", { type: "checkbox", checked: s.autoProvision });
  const links = h("input", { type: "checkbox", checked: s.allowLinks });
  const linkDays = h("input", { type: "number", min: "0", value: String(s.maxLinkDays) });
  const domains = h("input", { type: "text", value: s.allowedEmailDomains.join(", "), placeholder: "Any domain" });

  const settingsForm = h("form", {
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const g = parseBytes(global.value), q = parseBytes(quota.value), m = parseBytes(maxFile.value);
      if (g === null || q === null || m === null) return toast("Sizes look like: 500 GB, 2 TB, 0 = unlimited", "error");
      try {
        await api.put("/api/admin/settings", {
          globalStorageBytes: g, defaultUserQuotaBytes: q, maxFileBytes: m, autoProvision: auto.checked, allowLinks: links.checked,
          maxLinkDays: Number(linkDays.value) || 0, allowedEmailDomains: domains.value.split(/[\s,]+/).filter(Boolean),
        });
        toast("Settings saved"); reload();
      } catch (err: any) { toast(err.message, "error"); }
    },
  },
    h("div", { class: "grid3" },
      h("label", null, "Total storage limit (all users)", global, h("span", { class: "hint" }, "0 = unlimited")),
      h("label", null, "Default per-user quota", quota, h("span", { class: "hint" }, "0 = unlimited")),
      h("label", null, "Max file size", maxFile, h("span", { class: "hint" }, "0 = unlimited"))),
    h("div", { class: "grid3" },
      h("label", null, "Allowed email domains", domains, h("span", { class: "hint" }, "Comma separated. Empty = anyone your SSO lets in")),
      h("label", null, "Max share link lifetime (days)", linkDays, h("span", { class: "hint" }, "0 = links may never expire")),
      h("div", null,
        h("label", { class: "check" }, auto, "Create accounts automatically on first SSO sign-in"),
        h("label", { class: "check" }, links, "Allow public share links"))),
    h("div", { class: "actions" }, h("button", { class: "btn primary", type: "submit" }, "Save settings")),
  );

  const table = h("table", { class: "users" },
    h("thead", null, h("tr", null, ["User", "Used", "Quota", "Files", "Last sign-in", ""].map((t) => h("th", null, t)))),
    h("tbody", null, users.map((u) => h("tr", { class: u.disabled ? "disabled" : "" },
      h("td", null, h("strong", null, u.name || u.email), h("div", { class: "file-sub" }, u.email, u.isAdmin ? " · admin" : "", u.disabled ? " · disabled" : "", u.hasKeys ? "" : " · not set up")),
      h("td", null, formatBytes(u.usedBytes)),
      h("td", null, u.quotaBytes === null ? `Default (${s.defaultUserQuotaBytes ? formatBytes(s.defaultUserQuotaBytes) : "unlimited"})` : u.quotaBytes === 0 ? "Unlimited" : formatBytes(u.quotaBytes)),
      h("td", null, String(u.fileCount)),
      h("td", null, formatDate(u.lastLoginAt)),
      h("td", { class: "row gap wrap" },
        h("button", { class: "link-btn", onclick: async () => {
          const v = await promptDialog(`Quota for ${u.email}`, "Quota (e.g. 50 GB, 0 = unlimited, 'default' = use default)", u.quotaBytes === null ? "default" : formatBytes(u.quotaBytes));
          if (v === null) return;
          const isDefault = v.trim().toLowerCase() === "default";
          const bytes = isDefault ? null : parseBytes(v);
          if (!isDefault && bytes === null) return toast("Invalid size", "error");
          await api.patch(`/api/admin/users/${u.id}`, { quotaBytes: bytes }).catch((e) => toast(e.message, "error")); reload();
        } }, "Quota"),
        u.id !== me.id ? h("button", { class: "link-btn", onclick: async () => { await api.patch(`/api/admin/users/${u.id}`, { disabled: !u.disabled }).catch((e) => toast(e.message, "error")); reload(); } }, u.disabled ? "Enable" : "Disable") : null,
        u.id !== me.id ? h("button", { class: "link-btn", onclick: async () => { await api.patch(`/api/admin/users/${u.id}`, { isAdmin: !u.isAdmin }).catch((e) => toast(e.message, "error")); reload(); } }, u.isAdmin ? "Remove admin" : "Make admin") : null,
        u.id !== me.id ? h("button", { class: "link-btn danger", onclick: async () => {
          if (await confirmDialog("Delete user?", `Delete ${u.email} and permanently erase all of their files? This cannot be undone.`, "Delete user and files", true)) {
            await api.del(`/api/admin/users/${u.id}`).catch((e) => toast(e.message, "error")); reload();
          }
        } }, "Delete") : null,
      ),
    ))),
  );

  main.append(
    h("h1", null, "Admin"),
    h("div", { class: "alert subtle" }, "Admins manage accounts and limits. File names and contents are end-to-end encrypted and are never visible here."),
    h("div", { class: "stats" },
      stat("Users", String(ov.userCount)), stat("Files", String(ov.fileCount)),
      stat("Storage used", `${formatBytes(ov.totalUsedBytes)}${s.globalStorageBytes ? " of " + formatBytes(s.globalStorageBytes) : ""}`)),
    h("section", { class: "card" }, h("h2", null, "Limits & access"), settingsForm),
    h("section", { class: "card" }, h("h2", null, "Users"), h("div", { class: "table-wrap" }, table)),
    h("section", { class: "card" }, h("h2", null, "Audit log"), h("div", { class: "table-wrap" }, h("table", { class: "users" },
      h("thead", null, h("tr", null, ["When", "Who", "Action", "Detail", "IP"].map((t) => h("th", null, t)))),
      h("tbody", null, log.map((l) => h("tr", null, h("td", null, formatDate(l.at)), h("td", null, l.email ?? "—"), h("td", null, l.action), h("td", { class: "detail" }, l.detail), h("td", null, l.ip))))))),
  );
}

function stat(label: string, value: string) {
  return h("div", { class: "stat" }, h("div", { class: "stat-value" }, value), h("div", { class: "stat-label" }, label));
}
