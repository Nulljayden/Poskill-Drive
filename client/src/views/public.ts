// The page someone sees when they open a share link: /s/<linkId>#<secret>
import { api, ApiError, type ApiNode } from "../api";
import * as c from "../crypto";
import { fetchFile, iconFor, previewKind, saveParts, sortItems, type Meta } from "../drive";
import { clear, formatBytes, h, icon, toast } from "../ui";
import { showPreview } from "./files";

export async function publicView(root: HTMLElement) {
  const linkId = location.pathname.split("/")[2] ?? "";
  const fragment = location.hash.slice(1);
  const shell = (...children: any[]) => {
    clear(root);
    root.appendChild(h("div", { class: "auth-wrap" }, h("div", { class: "auth-card wide" },
      h("div", { class: "brand" }, icon("drive", "icon brand-icon"), h("span", null, "Poskill Drive")), ...children,
      h("p", { class: "muted small" }, icon("lock"), " Decrypted in your browser. The server cannot see this content."))));
  };
  if (!fragment) return shell(h("div", { class: "alert error" }, "This link is incomplete. Make sure you copied all of it, including the part after #."));

  let info: { pwSalt: string | null };
  try {
    info = await api.get(`/api/public/links/${linkId}`);
  } catch (e: any) {
    return shell(h("div", { class: "alert error" }, e.message));
  }

  const go = async (password: string | null) => {
    const m = await c.openLink(linkId, fragment, password, info.pwSalt);
    const headers = { "X-Link-Auth": m.auth };
    const rootRes = await api.get<{ linkKey: string; node: ApiNode }>(`/api/public/links/${linkId}/root`, headers);
    const key = await c.unwrapLinkKey(m.wrap, linkId, rootRes.node.id, rootRes.linkKey);
    const meta = await c.openMeta<Meta>(key, rootRes.node.id, rootRes.node.encMeta);
    const chunkUrl = (id: string) => (i: number) => `/api/public/links/${linkId}/files/${id}/chunks/${i}`;

    const fileCard = (n: ApiNode, k: c.SymKey, mt: Meta) => {
      const item = { ...n, key: k, meta: mt };
      const dl = async () => {
        try { toast("Decrypting…"); saveParts(await fetchFile(item, chunkUrl(n.id), headers), mt.name); } catch (e: any) { toast(e.message, "error"); }
      };
      return { item, dl };
    };

    if (rootRes.node.type === "file") {
      const { item, dl } = fileCard(rootRes.node, key, meta);
      shell(
        h("div", { class: "public-file" }, icon(iconFor(item), `icon file-icon big ${iconFor(item)}`), h("h1", null, meta.name), h("p", { class: "muted" }, formatBytes(meta.size ?? 0))),
        h("div", { class: "row gap center" },
          previewKind(meta) ? h("button", { class: "btn", onclick: () => showPreview(item, () => fetchFile(item, chunkUrl(item.id), headers), dl) }, "Preview") : null,
          h("button", { class: "btn primary", onclick: dl }, icon("download"), "Download")),
      );
      return;
    }

    // Folder: browse inside it.
    const browse = async (folderId: string, folderKey: c.SymKey, trail: { id: string; name: string; key: c.SymKey }[]) => {
      const { items } = await api.get<{ items: ApiNode[] }>(`/api/public/links/${linkId}/nodes?parent=${folderId}`, headers);
      const dec = [];
      for (const n of items) {
        try {
          const k = await c.unwrapKey(folderKey, n.wrappedKey, n.id);
          dec.push({ ...n, key: k, meta: await c.openMeta<Meta>(k, n.id, n.encMeta) });
        } catch { /* skip unreadable */ }
      }
      sortItems(dec);
      shell(
        h("nav", { class: "crumbs" }, trail.map((t, i) => [i ? h("span", { class: "sep" }, "/") : null,
          i === trail.length - 1 ? h("span", { class: "crumb current" }, t.name) : h("button", { class: "link-btn", onclick: () => browse(t.id, t.key, trail.slice(0, i + 1)) }, t.name)])),
        h("ul", { class: "files" }, dec.length ? dec.map((n) => {
          const { item, dl } = fileCard(n, n.key, n.meta);
          return h("li", { class: "file" },
            h("button", { class: "file-main", onclick: () => n.type === "folder" ? browse(n.id, n.key, [...trail, { id: n.id, name: n.meta.name, key: n.key }]) : previewKind(n.meta) ? showPreview(item, () => fetchFile(item, chunkUrl(n.id), headers), dl) : dl() },
              icon(iconFor(n), `icon file-icon ${iconFor(n)}`),
              h("span", { class: "file-text" }, h("span", { class: "file-name" }, n.meta.name), h("span", { class: "file-sub" }, n.type === "folder" ? "Folder" : formatBytes(n.meta.size ?? 0)))),
            n.type === "file" ? h("button", { class: "icon-btn", "aria-label": `Download ${n.meta.name}`, onclick: dl }, icon("download")) : null);
        }) : h("li", { class: "muted pad" }, "This folder is empty.")),
      );
    };
    await browse(rootRes.node.id, key, [{ id: rootRes.node.id, name: meta.name, key }]);
  };

  if (info.pwSalt) {
    const pw = h("input", { type: "password", required: true, autocomplete: "off" });
    const btn = h("button", { class: "btn primary block", type: "submit" }, "Open");
    shell(h("h1", null, "This link is password protected"), h("form", {
      onsubmit: async (e: Event) => {
        e.preventDefault();
        btn.disabled = true; btn.textContent = "Checking…";
        try { await go(pw.value); } catch (err: any) {
          toast(err instanceof ApiError && err.status === 403 ? "Wrong password." : err.message, "error");
          btn.disabled = false; btn.textContent = "Open";
        }
      },
    }, h("label", null, "Password", pw), btn));
    pw.focus();
  } else {
    shell(h("div", { class: "empty" }, "Decrypting…"));
    try { await go(null); } catch (e: any) { shell(h("div", { class: "alert error" }, e instanceof ApiError && e.status === 403 ? "This link is invalid or has been changed." : e.message)); }
  }
}
