import { api, type Me } from "../api";
import * as c from "../crypto";
import { Drive, fetchFile, iconFor, previewKind, saveParts, type Item } from "../drive";
import { clear, confirmDialog, formatBytes, formatDate, h, icon, modal, promptDialog, toast } from "../ui";

interface Ctx { drive: Drive; me: Me; refreshMe: () => Promise<void> }

/** Renders "My Drive" (folderId null), a folder, or "Shared with me" (folderId "shared"). */
export async function filesView(main: HTMLElement, ctx: Ctx, folderId: string | null | "shared") {
  clear(main);
  const loading = h("div", { class: "empty" }, "Decrypting…");
  main.appendChild(loading);

  let items: Item[] = [];
  let crumbs: { id: string | null; name: string }[] = [];
  let owner = true;
  let sharedList = false;
  let shareOwner: string | undefined;
  try {
    if (folderId === "shared") {
      sharedList = true; owner = false;
      items = await ctx.drive.incoming();
      crumbs = [{ id: "shared", name: "Shared with me" }];
    } else if (folderId) {
      const k = await ctx.drive.keyFor(folderId);
      owner = k.owner; shareOwner = k.shareOwner;
      items = await ctx.drive.list(folderId);
      crumbs = [owner ? { id: null, name: "My Drive" } : { id: "shared", name: "Shared with me" }, ...k.crumbs];
    } else {
      items = await ctx.drive.list(null);
      crumbs = [{ id: null, name: "My Drive" }];
    }
  } catch (e: any) {
    loading.textContent = e.status === 404 ? "This folder doesn't exist or you no longer have access." : `Could not open: ${e.message}`;
    return;
  }
  clear(main);
  const reload = () => filesView(main, ctx, folderId);
  const canWrite = owner && !sharedList;
  const parentId = folderId === "shared" ? null : folderId;

  // ----- toolbar -----
  const fileInput = h("input", { type: "file", multiple: true, class: "hidden", onchange: () => { uploadFiles([...fileInput.files!]); fileInput.value = ""; } });
  const toolbar = h("div", { class: "toolbar" },
    h("nav", { class: "crumbs", "aria-label": "Folder path" },
      crumbs.map((cr, i) => [i ? h("span", { class: "sep" }, "/") : null,
        i === crumbs.length - 1 ? h("span", { class: "crumb current" }, cr.name) : h("a", { class: "crumb", href: cr.id === null ? "#/" : cr.id === "shared" ? "#/shared" : `#/f/${cr.id}` }, cr.name)])),
    canWrite ? h("div", { class: "row gap" },
      h("button", { class: "btn", onclick: newFolder }, icon("plus"), h("span", { class: "label" }, "New folder")),
      h("button", { class: "btn primary", onclick: () => fileInput.click() }, icon("upload"), h("span", { class: "label" }, "Upload")),
      fileInput) : null,
  );
  main.appendChild(toolbar);
  if (shareOwner) main.appendChild(h("div", { class: "alert subtle" }, icon("users"), `Shared with you by ${shareOwner}. View only.`));

  // ----- list -----
  const list = h("ul", { class: "files" });
  if (!items.length) {
    main.appendChild(h("div", { class: "empty empty-big" },
      icon(sharedList ? "users" : "folder", "icon empty-icon"),
      h("p", null, h("strong", null, sharedList ? "Nothing has been shared with you yet" : "This folder is empty")),
      h("p", null, sharedList ? "When someone shares a file or folder with you, it appears here." : canWrite ? "Upload files, or drag and drop them anywhere on this page." : ""),
      canWrite ? h("div", { class: "row gap" },
        h("button", { class: "btn", onclick: newFolder }, icon("plus"), "New folder"),
        h("button", { class: "btn primary", onclick: () => fileInput.click() }, icon("upload"), "Upload files")) : null));
  }
  for (const it of items) {
    const sub = it.type === "folder" ? "Folder" : formatBytes(it.meta.size ?? 0);
    const extra = (it as any).ownerEmail ? ` · from ${(it as any).ownerEmail}` : ` · ${formatDate(it.updatedAt)}`;
    const row = h("li", { class: `file${it.broken ? " broken" : ""}` },
      h("button", { class: "file-main", onclick: () => open(it), disabled: it.broken },
        icon(iconFor(it), `icon file-icon ${iconFor(it)}`),
        h("span", { class: "file-text" }, h("span", { class: "file-name" }, it.meta.name), h("span", { class: "file-sub" }, sub + extra))),
      h("button", { class: "icon-btn", "aria-label": `Actions for ${it.meta.name}`, onclick: () => actions(it) }, icon("more")),
    );
    list.appendChild(row);
  }
  main.appendChild(list);

  // ----- drag & drop -----
  if (canWrite) {
    main.ondragover = (e) => { e.preventDefault(); main.classList.add("dropping"); };
    main.ondragleave = (e) => { if (e.target === main) main.classList.remove("dropping"); };
    main.ondrop = (e) => {
      e.preventDefault(); main.classList.remove("dropping");
      const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.size > 0 || f.type);
      if (files.length) uploadFiles(files);
    };
  } else {
    main.ondragover = main.ondrop = null;
  }

  function open(it: Item) {
    if (it.type === "folder") location.hash = `#/f/${it.id}`;
    else if (previewKind(it.meta)) preview(ctx, it);
    else download(ctx, it);
  }

  async function newFolder() {
    const name = await promptDialog("New folder", "Folder name", "", "Create");
    if (!name) return;
    try { await ctx.drive.createFolder(parentId, name); reload(); } catch (e: any) { toast(e.message, "error"); }
  }

  async function uploadFiles(files: File[]) {
    const max = ctx.me.maxFileBytes;
    for (const f of files) {
      if (max > 0 && f.size > max) { toast(`${f.name} is larger than the ${formatBytes(max)} limit.`, "error"); continue; }
      const job = uploadPanel().add(f.name);
      try {
        await ctx.drive.upload(parentId, f, (d, t) => job.progress(d, t), job.signal);
        job.done();
      } catch (e: any) {
        job.fail(e.name === "AbortError" ? "Cancelled" : e.message);
      }
      await ctx.refreshMe();
    }
    if (location.hash === (parentId ? `#/f/${parentId}` : "#/") || (!parentId && location.hash === "")) reload();
  }

  function actions(it: Item) {
    const btn = (label: string, ic: string, fn: () => void, cls = "") => h("button", { class: `sheet-btn ${cls}`, onclick: () => { close(); fn(); } }, icon(ic), label);
    const close = modal(it.meta.name, h("div", { class: "sheet" },
      it.type === "file" && previewKind(it.meta) ? btn("Preview", "image", () => preview(ctx, it)) : null,
      it.type === "file" ? btn("Download", "download", () => download(ctx, it)) : btn("Open", "folder", () => open(it)),
      canWrite ? btn("Share", "share", () => shareDialog(ctx, it)) : null,
      canWrite ? btn("Rename", "text", async () => {
        const name = await promptDialog("Rename", "New name", it.meta.name);
        if (name && name !== it.meta.name) { await ctx.drive.rename(it, name).catch((e) => toast(e.message, "error")); reload(); }
      }) : null,
      canWrite ? btn("Move", "folder", () => moveDialog(ctx, it, reload)) : null,
      canWrite ? btn("Delete", "close", async () => {
        const what = it.type === "folder" ? "this folder and everything in it" : "this file";
        if (await confirmDialog("Delete permanently?", `Delete ${what}? This cannot be undone. Shares and links to it will stop working.`, "Delete", true)) {
          await ctx.drive.remove(it).catch((e) => toast(e.message, "error"));
          await ctx.refreshMe(); reload();
        }
      }, "danger") : null,
      sharedList ? btn("Remove from my list", "close", async () => {
        await api.del(`/api/shares/${(it as any).shareId}`); reload();
      }, "danger") : null,
    ));
  }
}

// ---------- upload progress panel ----------
let panel: { el: HTMLElement; add: (name: string) => any } | null = null;
function uploadPanel() {
  if (panel && document.body.contains(panel.el)) return panel;
  const listEl = h("div", { class: "uploads-list" });
  const el = h("div", { class: "uploads" }, h("div", { class: "uploads-head" }, h("strong", null, "Uploads"), h("button", { class: "icon-btn", "aria-label": "Close", onclick: () => el.remove() }, icon("close"))), listEl);
  document.body.appendChild(el);
  panel = {
    el,
    add(name: string) {
      const ctl = new AbortController();
      const bar = h("div", { class: "bar-fill" });
      const status = h("span", { class: "file-sub" }, "Encrypting…");
      const cancel = h("button", { class: "link-btn", onclick: () => ctl.abort() }, "Cancel");
      listEl.prepend(h("div", { class: "upload" }, h("div", { class: "row between" }, h("span", { class: "file-name" }, name), cancel), h("div", { class: "bar" }, bar), status));
      return {
        signal: ctl.signal,
        progress: (d: number, t: number) => { const p = t ? Math.round((d / t) * 100) : 100; bar.classList.add("w"); bar.setAttribute("value", String(p)); setWidth(bar, p); status.textContent = `${p}% · ${formatBytes(d)} of ${formatBytes(t)}`; },
        done: () => { setWidth(bar, 100); status.textContent = "Encrypted and uploaded"; cancel.remove(); },
        fail: (m: string) => { bar.classList.add("error"); status.textContent = m; cancel.remove(); },
      };
    },
  };
  return panel;
}
// CSP forbids inline styles, so progress widths use a CSS class per 5% step.
function setWidth(el: HTMLElement, pct: number) {
  el.className = el.className.replace(/\bp\d+\b/g, "").trim() + ` p${Math.round(pct / 5) * 5}`;
}

// ---------- download & preview ----------
export async function download(ctx: Ctx, it: Item) {
  toast(`Decrypting ${it.meta.name}…`);
  try {
    const parts = await fetchFile(it, (i) => `/api/files/${it.id}/chunks/${i}`);
    saveParts(parts, it.meta.name);
  } catch (e: any) {
    toast(`Download failed: ${e.message}`, "error");
  }
  void ctx;
}

export async function showPreview(it: { meta: Item["meta"] }, getParts: () => Promise<Uint8Array[]>, onDownload: () => void) {
  const pk = previewKind(it.meta)!;
  const body = h("div", { class: "preview" }, h("div", { class: "empty" }, "Decrypting…"));
  let url = "";
  modal(it.meta.name, [body, h("div", { class: "actions" }, h("button", { class: "btn", onclick: onDownload }, icon("download"), "Download"))], { wide: true, onClose: () => url && URL.revokeObjectURL(url) });
  try {
    const parts = await getParts();
    clear(body);
    if (pk.kind === "text") {
      const text = new TextDecoder().decode(await new Blob(parts as BlobPart[]).arrayBuffer());
      body.appendChild(h("pre", { class: "text-preview" }, text.length > 2_000_000 ? text.slice(0, 2_000_000) + "\n…" : text));
    } else {
      url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: pk.mime }));
      if (pk.kind === "image") body.appendChild(h("img", { src: url, alt: it.meta.name }));
      if (pk.kind === "video") body.appendChild(h("video", { src: url, controls: true, playsinline: true }));
      if (pk.kind === "audio") body.appendChild(h("audio", { src: url, controls: true }));
    }
  } catch (e: any) {
    clear(body);
    body.appendChild(h("div", { class: "alert error" }, `Could not decrypt: ${e.message}`));
  }
}

function preview(ctx: Ctx, it: Item) {
  showPreview(it, () => fetchFile(it, (i) => `/api/files/${it.id}/chunks/${i}`), () => download(ctx, it));
}

// ---------- move ----------
function moveDialog(ctx: Ctx, it: Item, done: () => void) {
  const body = h("div", null);
  let close: () => void = () => {};
  const show = async (folderId: string | null, trail: { id: string | null; name: string }[]) => {
    clear(body);
    const folders = (await ctx.drive.list(folderId)).filter((f) => f.type === "folder" && f.id !== it.id && !f.broken);
    body.append(
      h("div", { class: "crumbs small" }, trail.map((t, i) => [i ? " / " : "", h("button", { class: "link-btn", onclick: () => show(t.id, trail.slice(0, i + 1)) }, t.name)])),
      h("ul", { class: "files compact" }, folders.length ? folders.map((f) => h("li", { class: "file" },
        h("button", { class: "file-main", onclick: () => show(f.id, [...trail, { id: f.id, name: f.meta.name }]) }, icon("folder", "icon file-icon folder"), h("span", { class: "file-name" }, f.meta.name)))) : h("li", { class: "muted pad" }, "No folders here")),
      h("div", { class: "actions" },
        h("button", { class: "btn", onclick: () => close() }, "Cancel"),
        h("button", { class: "btn primary", disabled: folderId === it.parentId, onclick: async () => {
          try { await ctx.drive.move(it, folderId); close(); done(); toast("Moved"); } catch (e: any) { toast(e.message, "error"); }
        } }, "Move here")),
    );
  };
  close = modal(`Move “${it.meta.name}”`, body);
  show(null, [{ id: null, name: "My Drive" }]);
}

// ---------- sharing ----------
function shareDialog(ctx: Ctx, it: Item) {
  const peopleList = h("ul", { class: "people" });
  const linkList = h("ul", { class: "people" });
  const refresh = async () => {
    const s = await api.get(`/api/nodes/${it.id}/sharing`);
    clear(peopleList); clear(linkList);
    if (!s.shares.length) peopleList.appendChild(h("li", { class: "muted" }, "Not shared with anyone."));
    for (const p of s.shares) peopleList.appendChild(h("li", null, h("span", null, h("strong", null, p.name || p.email), h("span", { class: "file-sub" }, p.email)),
      h("button", { class: "link-btn danger", onclick: async () => { await api.del(`/api/shares/${p.id}`); refresh(); } }, "Remove")));
    if (!s.links.length) linkList.appendChild(h("li", { class: "muted" }, "No links."));
    for (const l of s.links) {
      const bits = [l.hasPassword ? "password" : null, l.expiresAt ? `expires ${formatDate(l.expiresAt)}` : "never expires", `${l.downloadCount}${l.maxDownloads ? "/" + l.maxDownloads : ""} downloads`].filter(Boolean).join(" · ");
      linkList.appendChild(h("li", null, h("span", null, h("strong", null, "Link"), h("span", { class: "file-sub" }, bits)),
        h("button", { class: "link-btn danger", onclick: async () => { await api.del(`/api/links/${l.id}`); refresh(); } }, "Revoke")));
    }
  };

  // --- with a person ---
  const email = h("input", { type: "email", placeholder: "name@example.com", required: true, autocomplete: "off" });
  const found = h("div", null);
  const personForm = h("form", {
    onsubmit: async (e: Event) => {
      e.preventDefault();
      clear(found);
      try {
        const u = await api.get(`/api/users/lookup?email=${encodeURIComponent(email.value.trim())}`);
        const fp = await c.fingerprint(u.publicKey);
        const known = JSON.parse(localStorage.getItem("poskill:known-keys") ?? "{}");
        const changed = known[u.email] && known[u.email] !== fp;
        found.append(h("div", { class: `verify${changed ? " warn" : ""}` },
          h("div", null, h("strong", null, u.name || u.email), h("span", { class: "file-sub" }, u.email)),
          h("div", { class: "file-sub" }, "Security code — ask them to read theirs from Settings to be certain:"),
          h("code", { class: "fp" }, fp),
          changed ? h("div", { class: "alert error" }, "This person's security code has changed since you last shared with them. Confirm with them before sharing.") : null,
          h("button", { class: "btn primary", onclick: async () => {
            try {
              await ctx.drive.shareWith(it, u);
              known[u.email] = fp; localStorage.setItem("poskill:known-keys", JSON.stringify(known));
              toast(`Shared with ${u.email}`); clear(found); email.value = ""; refresh();
            } catch (err: any) { toast(err.message, "error"); }
          } }, `Share with ${u.name || u.email}`)));
      } catch (err: any) {
        found.append(h("div", { class: "alert error" }, err.message));
      }
    },
  }, h("div", { class: "row gap" }, email, h("button", { class: "btn", type: "submit" }, "Find")));

  // --- link ---
  const linkOut = h("div", null);
  const pw = h("input", { type: "password", placeholder: "Optional", autocomplete: "new-password" });
  const maxDays = ctx.me.maxLinkDays;
  const days = h("select", null, [1, 7, 30, 90, 365, 0].filter((d) => maxDays === 0 || (d > 0 && d <= maxDays)).map((d) => h("option", { value: String(d), selected: d === 7 }, d === 0 ? "Never" : `${d} day${d > 1 ? "s" : ""}`)));
  const maxDl = h("input", { type: "number", min: "1", placeholder: "Unlimited" });
  const linkForm = h("form", {
    onsubmit: async (e: Event) => {
      e.preventDefault();
      clear(linkOut);
      try {
        const d = Number(days.value);
        const url = await ctx.drive.createLink(it, { password: pw.value || null, expiresAt: d ? Date.now() + d * 86400_000 : null, maxDownloads: maxDl.value ? Number(maxDl.value) : null });
        const input = h("input", { type: "text", readonly: true, value: url, onfocus: (ev: Event) => (ev.target as HTMLInputElement).select() });
        linkOut.append(h("div", { class: "verify" }, h("div", { class: "row gap" }, input, h("button", { type: "button", class: "btn primary", onclick: () => navigator.clipboard.writeText(url).then(() => toast("Link copied")) }, "Copy")),
          h("p", { class: "file-sub" }, "The key is in the part of the link after #. It is never sent to the server, so this is the only time the full link can be shown. Anyone with the link", pw.value ? " and password" : "", " can open it.")));
        pw.value = "";
        refresh();
      } catch (err: any) { toast(err.message, "error"); }
    },
  },
    h("div", { class: "grid3" }, h("label", null, "Password", pw), h("label", null, "Expires", days), h("label", null, "Max downloads", maxDl)),
    h("button", { class: "btn", type: "submit" }, icon("link"), "Create link"));

  modal(`Share “${it.meta.name}”`, [
    h("h3", null, "People"), personForm, found, peopleList,
    ctx.me.allowLinks ? [h("h3", null, "Links"), linkForm, linkOut, linkList] : h("p", { class: "muted" }, "Share links are turned off on this server."),
  ], { wide: true });
  refresh();
}
