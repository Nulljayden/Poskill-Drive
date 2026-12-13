import { api, type Me } from "../api";
import { checkKey, Drive, fetchFile, iconFor, P_ADMIN, P_ALL, P_DELETE, P_READ, P_WRITE, PERM_LABELS, permsText, previewKind, saveParts, type Item, type Person, type SharedItem } from "../drive";
import { clear, confirmDialog, formatBytes, formatDate, h, icon, modal, promptDialog, toast } from "../ui";

interface Ctx { drive: Drive; me: Me; refreshMe: () => Promise<void> }

/** Renders "My Drive" (folderId null), a folder, or "Shared with me" (folderId "shared"). */
export async function filesView(main: HTMLElement, ctx: Ctx, folderId: string | null | "shared") {
  clear(main);
  const loading = h("div", { class: "empty" }, "Decrypting…");
  main.appendChild(loading);

  let items: Item[] = [];
  let waiting: { ownerEmail: string; ownerName: string }[] = [];
  let crumbs: { id: string | null; name: string }[] = [];
  let sharedList = false;
  let shareOwner: string | undefined;
  let perms = P_ALL; // what this user may do inside the current folder
  let shareRoot: { id: string; name: string } | null = null;
  try {
    if (folderId === "shared") {
      sharedList = true;
      const r = await ctx.drive.incoming();
      items = r.items; waiting = r.waiting;
      crumbs = [{ id: "shared", name: "Shared with me" }];
    } else if (folderId) {
      const k = await ctx.drive.keyFor(folderId);
      shareOwner = k.shareOwner; perms = k.perms;
      if (!k.owner) shareRoot = k.crumbs[0];
      items = await ctx.drive.list(folderId);
      crumbs = [k.owner ? { id: null, name: "My Drive" } : { id: "shared", name: "Shared with me" }, ...k.crumbs];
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
  const canWrite = !sharedList && !!(perms & P_WRITE);
  const parentId = folderId === "shared" ? null : folderId;
  // What the user may do with one item: in "Shared with me" it's that share's permissions;
  // elsewhere, the folder's (an item can't have less than the folder it's in).
  const itemPerms = (it: Item) => (sharedList ? (it as SharedItem).perms : perms);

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
  if (shareOwner) main.appendChild(h("div", { class: "alert subtle" }, icon("users"), `Shared with you by ${shareOwner}. You can: ${permsText(perms)}.`));
  if (sharedList && waiting.length) main.appendChild(h("div", { class: "alert subtle" }, icon("lock"),
    `${waiting.length} item${waiting.length > 1 ? "s" : ""} shared with you by ${[...new Set(waiting.map((w) => w.ownerName || w.ownerEmail))].join(", ")} will appear once their browser has encrypted the key for you. That happens automatically the next time they (or someone managing it) open Poskill Drive.`));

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
    const extra = sharedList ? ` · from ${(it as SharedItem).ownerName || (it as SharedItem).ownerEmail} · ${permsText((it as SharedItem).perms)}` : ` · ${formatDate(it.updatedAt)}`;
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
    const p = itemPerms(it);
    // Deleting or moving the item itself needs rights on the folder it's in, which a top-level share doesn't give.
    const inFolder = !sharedList;
    const btn = (label: string, ic: string, fn: () => void, cls = "") => h("button", { class: `sheet-btn ${cls}`, onclick: () => { close(); fn(); } }, icon(ic), label);
    const close = modal(it.meta.name, h("div", { class: "sheet" },
      it.type === "file" && previewKind(it.meta) ? btn("Preview", "image", () => preview(ctx, it)) : null,
      it.type === "file" ? btn("Download", "download", () => download(ctx, it)) : btn("Open", "folder", () => open(it)),
      p & P_ADMIN ? btn("Share", "share", () => shareDialog(ctx, it)) : null,
      p & P_WRITE ? btn("Rename", "text", async () => {
        const name = await promptDialog("Rename", "New name", it.meta.name);
        if (name && name !== it.meta.name) { await ctx.drive.rename(it, name).catch((e) => toast(e.message, "error")); reload(); }
      }) : null,
      inFolder && p & P_WRITE ? btn("Move", "folder", () => moveDialog(ctx, it, reload, shareRoot)) : null,
      inFolder && p & P_DELETE ? btn("Delete", "close", async () => {
        const what = it.type === "folder" ? "this folder and everything in it" : "this file";
        if (await confirmDialog("Delete permanently?", `Delete ${what}? This cannot be undone. Shares and links to it will stop working.`, "Delete", true)) {
          await ctx.drive.remove(it).catch((e) => toast(e.message, "error"));
          await ctx.refreshMe(); reload();
        }
      }, "danger") : null,
      sharedList ? btn("Remove from my list", "close", async () => {
        await api.del(`/api/shares/${(it as SharedItem).shareId}`); reload();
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
function moveDialog(ctx: Ctx, it: Item, done: () => void, root: { id: string; name: string } | null) {
  const body = h("div", null);
  let close: () => void = () => {};
  const show = async (folderId: string | null, trail: { id: string | null; name: string }[]): Promise<void> => {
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
  // People working in someone else's shared folder can only move things around inside that share.
  if (root) show(root.id, [root]);
  else show(null, [{ id: null, name: "My Drive" }]);
}

// ---------- sharing ----------
/** Read / Write / Delete / Admin checkboxes. Read is always on; you can't grant more than you have. */
function permBoxes(initial: number, mine: number, onChange?: (p: number) => void) {
  const boxes = PERM_LABELS.map(([bit, label]) => {
    const cb = h("input", { type: "checkbox", checked: !!(initial & bit), disabled: bit === P_READ || !(mine & bit), "data-perm": label.toLowerCase(),
      onchange: () => onChange?.(value()) }) as HTMLInputElement;
    return { bit, cb, el: h("label", { class: "perm", title: bit === P_READ ? "Everyone they share with can read" : !(mine & bit) ? "You don't have this permission yourself" : "" }, cb, label) };
  });
  const value = () => boxes.reduce((p, b) => (b.cb.checked ? p | b.bit : p), P_READ);
  return { el: h("div", { class: "perms" }, boxes.map((b) => b.el)), value };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function shareDialog(ctx: Ctx, it: Item) {
  let myPerms = P_ALL;
  const peopleList = h("ul", { class: "people" });
  const groupList = h("ul", { class: "people" });
  const linkList = h("ul", { class: "people" });
  const ownerLine = h("p", { class: "file-sub" });

  const statusText: Record<string, string> = {
    "active": "",
    "waiting-signin": "Waiting for them to sign in and set up their account",
    "waiting-key": "Finishing up — completes automatically",
  };

  const refresh = async () => {
    const s = await api.get(`/api/nodes/${it.id}/sharing`);
    myPerms = s.myPerms;
    ownerLine.textContent = `Owner: ${s.owner.name || s.owner.email}`;
    clear(peopleList); clear(groupList); clear(linkList);
    if (!s.people.length) peopleList.appendChild(h("li", { class: "muted" }, "Not shared with anyone yet."));
    for (const p of s.people) {
      const pb = permBoxes(p.perms, myPerms, async (v) => {
        try { await api.patch(`/api/shares/${p.id}`, { perms: v }); toast(`Updated ${p.name || p.email}`); } catch (e: any) { toast(e.message, "error"); refresh(); }
      });
      peopleList.appendChild(h("li", { class: "share-row" },
        h("span", null, h("strong", null, p.name || p.email), h("span", { class: "file-sub" }, p.email),
          statusText[p.status] ? h("span", { class: "pill" }, statusText[p.status]) : null),
        h("div", { class: "share-controls" }, pb.el,
          h("button", { class: "link-btn danger", onclick: async () => { await api.del(`/api/shares/${p.id}`).catch((e) => toast(e.message, "error")); refresh(); } }, "Remove"))));
    }
    if (!s.groups.length) groupList.appendChild(h("li", { class: "muted" }, "No groups."));
    for (const g of s.groups) {
      const pb = permBoxes(g.perms, myPerms, async (v) => {
        try { await api.patch(`/api/group-shares/${g.id}`, { perms: v }); toast(`Updated ${g.name}`); } catch (e: any) { toast(e.message, "error"); refresh(); }
      });
      groupList.appendChild(h("li", { class: "share-row" },
        h("span", null, h("strong", null, icon("users"), " ", g.name), h("span", { class: "file-sub" }, `${g.members} member${g.members === 1 ? "" : "s"} · ${g.active} with access so far`)),
        h("div", { class: "share-controls" }, pb.el,
          h("button", { class: "link-btn danger", onclick: async () => { await api.del(`/api/group-shares/${g.id}`).catch((e) => toast(e.message, "error")); refresh(); } }, "Remove"))));
    }
    if (!s.links.length) linkList.appendChild(h("li", { class: "muted" }, "No links."));
    for (const l of s.links) {
      const bits = [l.hasPassword ? "password" : null, l.expiresAt ? `expires ${formatDate(l.expiresAt)}` : "never expires", `${l.downloadCount}${l.maxDownloads ? "/" + l.maxDownloads : ""} downloads`].filter(Boolean).join(" · ");
      linkList.appendChild(h("li", null, h("span", null, h("strong", null, "Link"), h("span", { class: "file-sub" }, bits)),
        h("button", { class: "link-btn danger", onclick: async () => { await api.del(`/api/links/${l.id}`); refresh(); } }, "Revoke")));
    }
  };

  // --- find people and groups by name ---
  const search = h("input", { type: "search", placeholder: "Search by name or email…", autocomplete: "off", "aria-label": "Search people and groups" }) as HTMLInputElement;
  const results = h("div", { class: "results" });
  const picked = h("div", null);
  let timer: any;
  let seq = 0;
  search.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(runSearch, 250);
  };
  async function runSearch() {
    const q = search.value.trim();
    const mine = ++seq;
    clear(results);
    if (q.length < 2) return;
    try {
      const r = await api.get(`/api/directory/search?q=${encodeURIComponent(q)}`);
      if (mine !== seq) return; // a newer search is running
      const list = h("ul", { class: "files compact" });
      for (const u of r.users as Person[]) {
        list.appendChild(h("li", { class: "file" }, h("button", { class: "file-main", "data-email": u.email, onclick: () => pickPerson(u) },
          icon("users", "icon file-icon"),
          h("span", { class: "file-text" }, h("span", { class: "file-name" }, u.name || u.email),
            h("span", { class: "file-sub" }, u.email + (u.publicKey ? "" : " · hasn't set up Poskill Drive yet"))))));
      }
      for (const g of r.groups as { id: string; name: string; memberCount: number | null }[]) {
        list.appendChild(h("li", { class: "file" }, h("button", { class: "file-main", onclick: () => pickGroup(g) },
          icon("users", "icon file-icon folder"),
          h("span", { class: "file-text" }, h("span", { class: "file-name" }, g.name),
            h("span", { class: "file-sub" }, `Group${g.memberCount != null ? ` · ${g.memberCount} members` : ""}`)))));
      }
      if (!r.users.length && !r.groups.length) {
        if (EMAIL_RE.test(q)) {
          const email = q.toLowerCase();
          list.appendChild(h("li", { class: "file" }, h("button", { class: "file-main", onclick: () => pickPerson({ email, name: email, userId: null, publicKey: null }) },
            icon("plus", "icon file-icon"), h("span", { class: "file-text" }, h("span", { class: "file-name" }, `Invite ${email}`), h("span", { class: "file-sub" }, "They'll get access after they sign in with SSO")))));
        } else {
          list.appendChild(h("li", { class: "muted pad" }, r.directory ? "No one found." : "No one found. Only people who have signed in before can be found by name — or type their full email address."));
        }
      }
      results.append(list);
      if (r.warning) results.append(h("div", { class: "alert subtle" }, `Directory search isn't working right now: ${r.warning}`));
    } catch (e: any) {
      results.append(h("div", { class: "alert error" }, e.message));
    }
  }

  async function pickPerson(u: Person) {
    clear(results); clear(picked); search.value = "";
    const pb = permBoxes(P_READ, myPerms);
    let warn: HTMLElement | null = null, code: HTMLElement | null = null;
    if (u.publicKey) {
      const { fp, changed } = await checkKey(u.email, u.publicKey);
      code = h("div", null, h("div", { class: "file-sub" }, "Security code — ask them to read theirs from Settings to be certain:"), h("code", { class: "fp" }, fp));
      if (changed) warn = h("div", { class: "alert error" }, "This person's security code has changed since you last shared with them. Confirm with them before sharing.");
    }
    picked.append(h("div", { class: `verify${warn ? " warn" : ""}` },
      h("div", null, h("strong", null, u.name || u.email), h("span", { class: "file-sub" }, ` ${u.email}`)),
      u.publicKey ? null : h("p", { class: "file-sub" }, "They haven't set up Poskill Drive yet. The share will finish automatically after they sign in and choose a passphrase."),
      code, warn, h("div", { class: "file-sub" }, "Permissions"), pb.el,
      h("div", { class: "row gap" },
        h("button", { class: "btn", onclick: () => clear(picked) }, "Cancel"),
        h("button", { class: "btn primary", onclick: async () => {
          try {
            await ctx.drive.shareWith(it, u, pb.value());
            toast(`Shared with ${u.name || u.email}`); clear(picked); refresh();
          } catch (err: any) { toast(err.message, "error"); }
        } }, `Share with ${u.name || u.email}`))));
  }

  function pickGroup(g: { id: string; name: string; memberCount: number | null }) {
    clear(results); clear(picked); search.value = "";
    const pb = permBoxes(P_READ, myPerms);
    picked.append(h("div", { class: "verify" },
      h("div", null, h("strong", null, icon("users"), " ", g.name), h("span", { class: "file-sub" }, " group")),
      h("p", { class: "file-sub" }, "Everyone in this SSO group gets access, including people who join it later. Members who haven't set up Poskill Drive yet get access after they do. Group membership is decided by your SSO server, so only share with groups you trust it to manage."),
      h("div", { class: "file-sub" }, "Permissions"), pb.el,
      h("div", { class: "row gap" },
        h("button", { class: "btn", onclick: () => clear(picked) }, "Cancel"),
        h("button", { class: "btn primary", onclick: async () => {
          try {
            await ctx.drive.shareWithGroup(it, g, pb.value());
            await ctx.drive.completePending();
            toast(`Shared with ${g.name}`); clear(picked); refresh();
          } catch (err: any) { toast(err.message, "error"); }
        } }, `Share with ${g.name}`))));
  }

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
          h("p", { class: "file-sub" }, "The key is in the part of the link after #. It is never sent to the server, so this is the only time the full link can be shown. Anyone with the link", pw.value ? " and password" : "", " can open it (read only).")));
        pw.value = "";
        refresh();
      } catch (err: any) { toast(err.message, "error"); }
    },
  },
    h("div", { class: "grid3" }, h("label", null, "Password", pw), h("label", null, "Expires", days), h("label", null, "Max downloads", maxDl)),
    h("button", { class: "btn", type: "submit" }, icon("link"), "Create link"));

  modal(`Share “${it.meta.name}”`, [
    ownerLine,
    h("h3", null, "Add people or groups"), search, results, picked,
    h("h3", null, "People"), peopleList,
    h("h3", null, "Groups"), groupList,
    ctx.me.allowLinks ? [h("h3", null, "Links"), linkForm, linkOut, linkList] : h("p", { class: "muted" }, "Share links are turned off on this server."),
  ], { wide: true });
  // Finish any shares that were waiting for someone to set up their account, then show the lists.
  ctx.drive.completePending().catch(() => {}).finally(refresh);
}
