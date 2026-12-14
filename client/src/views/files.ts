import { api, type Me } from "../api";
import { checkKey, Drive, fetchFile, iconFor, mimeFor, P_ADMIN, P_ALL, P_DELETE, P_READ, P_WRITE, PERM_LABELS, permsText, previewKind, saveParts, type Item, type Person, type SharedItem } from "../drive";
import { clear, confirmDialog, formatBytes, formatDate, h, icon, modal, promptDialog, toast } from "../ui";
import { archiveKind, copyItems, extractArchive, filesFromDrop, makeZip, uniqueName, uploadTree, type DroppedFile } from "../fileops";
import { isEditable, openEditor } from "./editor";
import { task } from "./progress";

interface Ctx { drive: Drive; me: Me; refreshMe: () => Promise<void> }

/** Renders "My Drive" (folderId null), a folder, or "Shared with me" (folderId "shared"). */
let renderSeq = 0;
export async function filesView(main: HTMLElement, ctx: Ctx, folderId: string | null | "shared") {
  // If the user navigates while this is still loading, a newer render wins.
  const mySeq = ++renderSeq;
  const startHash = location.hash;
  const stale = () => mySeq !== renderSeq || location.hash !== startHash;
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
    if (stale()) return;
    loading.textContent = e.status === 404 ? "This folder doesn't exist or you no longer have access." : `Could not open: ${e.message}`;
    return;
  }
  if (stale()) return;
  clear(main);
  const here = location.hash;
  const reload = () => { if (location.hash === here) filesView(main, ctx, folderId); };
  const canWrite = !sharedList && !!(perms & P_WRITE);
  const canDelete = !sharedList && !!(perms & P_DELETE);
  const parentId = folderId === "shared" ? null : folderId;
  const names = () => items.map((i) => i.meta.name);
  // What the user may do with one item: in "Shared with me" it's that share's permissions;
  // elsewhere, the folder's (an item can't have less than the folder it's in).
  const itemPerms = (it: Item) => (sharedList ? (it as SharedItem).perms : perms);
  const selected = new Set<string>();

  // ----- toolbar -----
  const fileInput = h("input", { type: "file", multiple: true, class: "hidden upload-files", onchange: () => { uploadFiles([...fileInput.files!].map((f) => ({ path: f.name, file: f })), []); fileInput.value = ""; } }) as HTMLInputElement;
  const folderInput = h("input", { type: "file", multiple: true, class: "hidden upload-folder", webkitdirectory: true, onchange: () => {
    uploadFiles([...folderInput.files!].map((f) => ({ path: (f as any).webkitRelativePath || f.name, file: f })), []); folderInput.value = "";
  } }) as HTMLInputElement;
  const filter = h("input", { type: "search", class: "filter", placeholder: "Filter this folder", "aria-label": "Filter by name", oninput: () => renderList() }) as HTMLInputElement;
  const sortSel = h("select", { class: "sort", "aria-label": "Sort by", onchange: () => { localStorage.setItem("poskill:sort", sortSel.value); renderList(); } },
    h("option", { value: "name" }, "Name"), h("option", { value: "date" }, "Newest"), h("option", { value: "size" }, "Largest")) as HTMLSelectElement;
  sortSel.value = localStorage.getItem("poskill:sort") ?? "name";
  const toolbar = h("div", { class: "toolbar" },
    h("nav", { class: "crumbs", "aria-label": "Folder path" },
      crumbs.map((cr, i) => [i ? h("span", { class: "sep" }, "/") : null,
        i === crumbs.length - 1 ? h("span", { class: "crumb current" }, cr.name) : h("a", { class: "crumb", href: cr.id === null ? "#/" : cr.id === "shared" ? "#/shared" : `#/f/${cr.id}` }, cr.name)])),
    canWrite ? h("div", { class: "row gap" },
      h("button", { class: "btn", onclick: newMenu }, icon("plus"), h("span", { class: "label" }, "New")),
      h("button", { class: "btn primary", onclick: () => fileInput.click() }, icon("upload"), h("span", { class: "label" }, "Upload")),
      fileInput, folderInput) : null,
  );
  main.appendChild(toolbar);
  if (shareOwner) main.appendChild(h("div", { class: "alert subtle" }, icon("users"), `Shared with you by ${shareOwner}. You can: ${permsText(perms)}.`));
  if (sharedList && waiting.length) main.appendChild(h("div", { class: "alert subtle" }, icon("lock"),
    `${waiting.length} item${waiting.length > 1 ? "s" : ""} shared with you by ${[...new Set(waiting.map((w) => w.ownerName || w.ownerEmail))].join(", ")} will appear once their browser has encrypted the key for you. That happens automatically the next time they (or someone managing it) open Poskill Drive.`));

  // ----- list -----
  if (!items.length) {
    main.appendChild(h("div", { class: "empty empty-big" },
      icon(sharedList ? "users" : "folder", "icon empty-icon"),
      h("p", null, h("strong", null, sharedList ? "Nothing has been shared with you yet" : "This folder is empty")),
      h("p", null, sharedList ? "When someone shares a file or folder with you, it appears here." : canWrite ? "Upload files or folders, or drag and drop them anywhere on this page." : ""),
      canWrite ? h("div", { class: "row gap" },
        h("button", { class: "btn", onclick: newMenu }, icon("plus"), "New"),
        h("button", { class: "btn primary", onclick: () => fileInput.click() }, icon("upload"), "Upload files")) : null));
  }
  const selectAll = h("input", { type: "checkbox", "aria-label": "Select all", onchange: () => {
    for (const it of visible()) selectAll.checked ? selected.add(it.id) : selected.delete(it.id);
    renderList();
  } }) as HTMLInputElement;
  const selBar = h("div", { class: "selbar", hidden: true });
  const listHead = h("div", { class: "list-head" }, h("label", { class: "check select-all" }, selectAll, h("span", { class: "file-sub" }, "Select all")), h("div", { class: "row gap" }, filter, sortSel));
  const list = h("ul", { class: "files" });
  if (items.length) main.append(listHead, selBar, list);

  function visible(): Item[] {
    const q = filter.value.trim().toLowerCase();
    const v = q ? items.filter((i) => i.meta.name.toLowerCase().includes(q)) : [...items];
    const folderFirst = (a: Item, b: Item) => (a.type === b.type ? 0 : a.type === "folder" ? -1 : 1);
    if (sortSel.value === "date") v.sort((a, b) => folderFirst(a, b) || b.updatedAt - a.updatedAt);
    else if (sortSel.value === "size") v.sort((a, b) => folderFirst(a, b) || (b.meta.size ?? 0) - (a.meta.size ?? 0));
    return v; // already sorted by name
  }

  function renderList() {
    clear(list);
    const v = visible();
    for (const it of v) {
      const sub = it.type === "folder" ? "Folder" : formatBytes(it.meta.size ?? 0);
      const extra = sharedList ? ` · from ${(it as SharedItem).ownerName || (it as SharedItem).ownerEmail} · ${permsText((it as SharedItem).perms)}` : ` · ${formatDate(it.updatedAt)}`;
      const cb = h("input", { type: "checkbox", class: "select", "aria-label": `Select ${it.meta.name}`, checked: selected.has(it.id), disabled: it.broken,
        onchange: () => { cb.checked ? selected.add(it.id) : selected.delete(it.id); renderSel(); row.classList.toggle("selected", cb.checked); } }) as HTMLInputElement;
      const row = h("li", { class: `file${it.broken ? " broken" : ""}${selected.has(it.id) ? " selected" : ""}` },
        cb,
        h("button", { class: "file-main", onclick: () => open(it), disabled: it.broken },
          icon(iconFor(it), `icon file-icon ${iconFor(it)}`),
          h("span", { class: "file-text" }, h("span", { class: "file-name" }, it.meta.name), h("span", { class: "file-sub" }, sub + extra))),
        h("button", { class: "icon-btn", "aria-label": `Actions for ${it.meta.name}`, onclick: () => actions(it) }, icon("more")),
      );
      list.appendChild(row);
    }
    if (!v.length && items.length) list.appendChild(h("li", { class: "muted pad" }, "Nothing matches the filter."));
    renderSel();
  }

  function selection(): Item[] { return items.filter((i) => selected.has(i.id) && !i.broken); }

  function renderSel() {
    const sel = selection();
    selectAll.checked = sel.length > 0 && visible().every((i) => selected.has(i.id) || i.broken);
    selectAll.indeterminate = sel.length > 0 && !selectAll.checked;
    clear(selBar);
    selBar.hidden = !sel.length;
    if (!sel.length) return;
    const b = (label: string, ic: string, fn: () => void, cls = "") => h("button", { class: `btn small ${cls}`, onclick: fn }, icon(ic), h("span", { class: "label" }, label));
    selBar.append(
      h("strong", null, `${sel.length} selected`),
      h("div", { class: "row gap wrap" },
        b("Download", "download", () => downloadMany(sel)),
        canWrite ? b("Compress", "archive", () => compress(sel)) : null,
        b("Copy to…", "copy", () => copyTo(sel)),
        canWrite && canMoveHere() ? b("Move to…", "folder", () => moveTo(sel)) : null,
        canDelete ? b("Delete", "trash", () => removeMany(sel), "danger") : null,
        h("button", { class: "link-btn", onclick: () => { selected.clear(); renderList(); } }, "Clear")));
  }
  renderList();

  // Moving things out of a shared item itself needs rights on the folder above it, which a share doesn't give.
  function canMoveHere() { return !sharedList; }

  // ----- drag & drop (files and whole folders) -----
  if (canWrite) {
    main.ondragover = (e) => { e.preventDefault(); main.classList.add("dropping"); };
    main.ondragleave = (e) => { if (e.target === main) main.classList.remove("dropping"); };
    main.ondrop = async (e) => {
      e.preventDefault(); main.classList.remove("dropping");
      if (!e.dataTransfer) return;
      const { files, dirs } = await filesFromDrop(e.dataTransfer);
      if (files.length || dirs.length) uploadFiles(files, dirs);
    };
  } else {
    main.ondragover = main.ondrop = null;
  }

  function open(it: Item) {
    if (it.type === "folder") location.hash = `#/f/${it.id}`;
    else if (isEditable(it)) edit(it);
    else if (previewKind(it.meta)) preview(ctx, it);
    else download(ctx, it);
  }

  function newMenu() {
    const btn = (label: string, ic: string, fn: () => void) => h("button", { class: "sheet-btn", onclick: () => { close(); fn(); } }, icon(ic), label);
    const close = modal("New", h("div", { class: "sheet" },
      btn("Folder", "folder", newFolder),
      btn("Text file", "text", newTextFile),
      btn("Upload files", "upload", () => fileInput.click()),
      btn("Upload a folder", "upload", () => folderInput.click())));
  }

  async function newFolder() {
    const name = await promptDialog("New folder", "Folder name", "", "Create");
    if (!name) return;
    try { await ctx.drive.createFolder(parentId, uniqueName(names(), name)); reload(); } catch (e: any) { toast(e.message, "error"); }
  }

  async function newTextFile() {
    let name = await promptDialog("New text file", "File name", "Untitled.txt", "Create");
    if (!name) return;
    if (!name.includes(".")) name += ".txt";
    try {
      name = uniqueName(names(), name);
      const id = await ctx.drive.upload(parentId, new File([], name, { type: mimeFor(name) }));
      const created = (await ctx.drive.list(parentId)).find((i) => i.id === id);
      reload();
      if (created) edit(created);
    } catch (e: any) { toast(e.message, "error"); }
  }

  async function uploadFiles(files: DroppedFile[], dirs: string[]) {
    const failed = await uploadTree(ctx.drive, parentId, files, dirs, (f) => task(f.path), ctx.me.maxFileBytes);
    await ctx.refreshMe();
    if (failed) toast(`${failed} file${failed > 1 ? "s" : ""} could not be uploaded — see the Activity panel.`, "error");
    reload();
  }

  function edit(it: Item) {
    openEditor({
      drive: ctx.drive, item: it, canWrite: !!(itemPerms(it) & P_WRITE),
      onSaved: () => { ctx.refreshMe(); },
      saveCopy: async (text, name) => {
        await ctx.drive.upload(sharedList ? null : parentId, new File([text], uniqueName(names(), name), { type: it.meta.mime || mimeFor(name) }));
        ctx.refreshMe();
      },
    }).then(() => {}, () => {});
    // Refresh the list when the editor closes so sizes/dates are current.
    const obs = new MutationObserver(() => { if (!document.querySelector(".editor")) { obs.disconnect(); reload(); } });
    obs.observe(document.body, { childList: true });
  }

  // ----- archive & bulk operations -----
  async function downloadMany(sel: Item[]) {
    if (sel.length === 1 && sel[0].type === "file") return download(ctx, sel[0]);
    const name = sel.length === 1 ? `${sel[0].meta.name}.zip` : `${crumbs[crumbs.length - 1].name || "Files"}.zip`;
    const job = task(name, "Decrypting and zipping…");
    try {
      const blob = await makeZip(ctx.drive, sel, (d, t) => job.progress(d, t), job.signal);
      saveParts([new Uint8Array(await blob.arrayBuffer())], name);
      job.done("Downloaded");
    } catch (e: any) { job.fail(e.name === "AbortError" ? "Cancelled" : e.message); }
  }

  async function compress(sel: Item[]) {
    const suggested = sel.length === 1 ? `${sel[0].meta.name.replace(/\.[^.]+$/, "") || sel[0].meta.name}.zip` : "Archive.zip";
    let name = await promptDialog("Compress to a zip file", "Name of the zip file", uniqueName(names(), suggested), "Compress");
    if (!name) return;
    if (!/\.zip$/i.test(name)) name += ".zip";
    name = uniqueName(names(), name);
    const job = task(name, "Decrypting and zipping…");
    try {
      const blob = await makeZip(ctx.drive, sel, (d, t) => job.progress(d, t), job.signal);
      job.status("Encrypting and uploading…");
      await ctx.drive.upload(parentId, new File([blob], name, { type: "application/zip" }), (d, t) => job.progress(d, t), job.signal);
      job.done(`Created ${name}`);
      await ctx.refreshMe();
      selected.clear(); reload();
    } catch (e: any) { job.fail(e.name === "AbortError" ? "Cancelled" : e.message); }
  }

  async function extract(it: Item) {
    const job = task(it.meta.name, "Decrypting…");
    const left = ctx.me.quotaBytes ? Math.max(0, ctx.me.quotaBytes - ctx.me.usedBytes) : Infinity;
    try {
      const n = await extractArchive(ctx.drive, it, parentId, names(), {
        maxBytes: Math.min(shareRoot ? Infinity : left, 20 * 1024 ** 3), maxFileBytes: ctx.me.maxFileBytes,
        onProgress: (t) => job.status(t), signal: job.signal,
      });
      job.done(`Extracted ${n} file${n === 1 ? "" : "s"}`);
    } catch (e: any) { job.fail(e.name === "AbortError" ? "Cancelled" : e.message); }
    await ctx.refreshMe();
    reload();
  }

  // Where the folder picker opens: here, if you can add to this folder; otherwise your drive.
  function pickerStart() {
    if (sharedList || !canWrite) return { owner: null, trail: [] };
    const trail = crumbs.map((c) => ({ id: c.id === "shared" ? "shared" : c.id, name: c.name }));
    return { owner: shareOwner ?? null, trail };
  }

  async function copyTo(sel: Item[], dest?: { id: string | null; names: string[] }) {
    dest ??= await pickFolder(ctx, `Copy ${sel.length === 1 ? `“${sel[0].meta.name}”` : `${sel.length} items`} to…`, "Copy here", new Set(sel.map((s) => s.id)), pickerStart());
    if (!dest) return;
    const job = task(sel.length === 1 ? sel[0].meta.name : `${sel.length} items`, "Copying…");
    try {
      const n = await copyItems(ctx.drive, sel, dest.id, dest.names, (t) => job.status(t), job.signal);
      job.done(`Copied (${n} file${n === 1 ? "" : "s"})`);
    } catch (e: any) { job.fail(e.name === "AbortError" ? "Cancelled" : e.message); }
    await ctx.refreshMe();
    selected.clear(); reload();
  }

  async function moveTo(sel: Item[]) {
    const dest = await pickFolder(ctx, `Move ${sel.length === 1 ? `“${sel[0].meta.name}”` : `${sel.length} items`} to…`, "Move here", new Set(sel.map((s) => s.id)), pickerStart());
    if (!dest) return;
    if (dest.id === parentId) return toast("They're already in that folder.");
    const from = shareOwner ?? null;
    if (dest.owner !== from) {
      const msg = dest.owner
        ? `This folder belongs to ${dest.owner}. Moving ${sel.length === 1 ? "it" : "these"} there makes ${dest.owner} the owner: ${sel.length === 1 ? "it" : "they"} will use their storage, and anyone they share the folder with can see ${sel.length === 1 ? "it" : "them"}. Shares and links you made on ${sel.length === 1 ? "it" : "these items"} are removed.`
        : `${sel.length === 1 ? "It" : "They"} will be yours: ${sel.length === 1 ? "it" : "they"} will use your storage and will no longer be in ${from}'s shared folder. Shares and links on ${sel.length === 1 ? "it" : "these items"} are removed.`;
      if (!(await confirmDialog(dest.owner ? `Move into ${dest.owner}'s folder?` : "Move into your drive?", msg, "Move"))) return;
    }
    let failed = 0;
    for (const it of sel) await ctx.drive.move(it, dest.id).catch((e) => { failed++; toast(`${it.meta.name}: ${e.message}`, "error"); });
    if (sel.length - failed) toast(`Moved ${sel.length - failed} item${sel.length - failed === 1 ? "" : "s"}`);
    selected.clear(); reload();
  }

  async function removeMany(sel: Item[]) {
    const what = sel.length === 1 ? `“${sel[0].meta.name}”${sel[0].type === "folder" ? " and everything in it" : ""}` : `${sel.length} items (and everything inside any folders)`;
    if (!(await confirmDialog("Delete permanently?", `Delete ${what}? This cannot be undone. Shares and links to them will stop working.`, "Delete", true))) return;
    for (const it of sel) await ctx.drive.remove(it).catch((e) => toast(`${it.meta.name}: ${e.message}`, "error"));
    await ctx.refreshMe();
    selected.clear(); reload();
  }

  function actions(it: Item) {
    const p = itemPerms(it);
    const inFolder = !sharedList;
    const btn = (label: string, ic: string, fn: () => void, cls = "") => h("button", { class: `sheet-btn ${cls}`, onclick: () => { close(); fn(); } }, icon(ic), label);
    const editable = isEditable(it);
    const close = modal(it.meta.name, h("div", { class: "sheet" },
      editable ? btn(p & P_WRITE ? "Edit" : "Open as text", "text", () => edit(it)) : null,
      it.type === "file" && previewKind(it.meta) ? btn("Preview", "image", () => preview(ctx, it)) : null,
      it.type === "file" ? btn("Download", "download", () => download(ctx, it)) : btn("Open", "folder", () => open(it)),
      it.type === "folder" ? btn("Download as zip", "download", () => downloadMany([it])) : null,
      p & P_ADMIN ? btn("Share", "share", () => shareDialog(ctx, it)) : null,
      canWrite && archiveKind(it.meta.name) && it.type === "file" ? btn("Extract here", "archive", () => extract(it)) : null,
      canWrite ? btn("Compress to zip", "archive", () => compress([it])) : null,
      canWrite ? btn("Make a copy", "copy", () => copyTo([it], { id: parentId, names: names() })) : null,
      btn(sharedList ? "Save a copy to…" : "Copy to…", "copy", () => copyTo([it])),
      p & P_WRITE ? btn("Rename", "text", async () => {
        const name = await promptDialog("Rename", "New name", it.meta.name);
        if (name && name !== it.meta.name) { await ctx.drive.rename(it, name).catch((e) => toast(e.message, "error")); reload(); }
      }) : null,
      inFolder && p & P_WRITE ? btn("Move to…", "folder", () => moveTo([it])) : null,
      btn("Details", "info", () => details(it)),
      inFolder && p & P_DELETE ? btn("Delete", "trash", () => removeMany([it]), "danger") : null,
      sharedList ? btn("Remove from my list", "close", async () => {
        await api.del(`/api/shares/${(it as SharedItem).shareId}`); reload();
      }, "danger") : null,
    ));
  }

  function details(it: Item) {
    const row = (k: string, v: string) => h("tr", null, h("th", null, k), h("td", null, v));
    modal(it.meta.name, h("table", { class: "details" },
      row("Type", it.type === "folder" ? "Folder" : it.meta.mime || "File"),
      it.type === "file" ? row("Size", `${formatBytes(it.meta.size ?? 0)} (${formatBytes(it.size)} encrypted)`) : null,
      it.meta.mtime ? row("Last modified", formatDate(it.meta.mtime)) : null,
      row("Added", formatDate(it.createdAt)),
      row("Changed on server", formatDate(it.updatedAt)),
      sharedList ? row("Shared by", (it as SharedItem).ownerName || (it as SharedItem).ownerEmail) : null,
      row("Your permissions", permsText(itemPerms(it))),
      row("Encryption", "AES-256-GCM, encrypted on your device")));
  }
}

// ---------- download & preview ----------
export async function download(ctx: Ctx, it: Item) {
  toast(`Decrypting ${it.meta.name}…`);
  try {
    await ctx.drive.refresh(it);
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
  showPreview(it, async () => { await ctx.drive.refresh(it); return fetchFile(it, (i) => `/api/files/${it.id}/chunks/${i}`); }, () => download(ctx, it));
}

// ---------- choosing a folder (copy / move) ----------
interface Dest { id: string | null; names: string[]; owner: string | null } // owner: null = you, else the share owner's email
type Place = { id: string | null; name: string };

/** Lets the user browse to a folder they can write to: in their own drive, or in a folder shared with them. */
function pickFolder(ctx: Ctx, title: string, actionLabel: string, exclude: Set<string>, start: { owner: string | null; trail: Place[] }): Promise<Dest | undefined> {
  return new Promise((resolve) => {
    const body = h("div", null);
    let result: Dest | undefined;
    const close = modal(title, body, { onClose: () => resolve(result) });
    const SHARED: Place = { id: "shared", name: "Shared with me" };
    const MINE: Place = { id: null, name: "My Drive" };

    const show = async (owner: string | null, trail: Place[]): Promise<void> => {
      const here = trail[trail.length - 1];
      const atSharedList = here.id === "shared";
      clear(body).append(h("div", { class: "empty" }, "Decrypting…"));
      let all: Item[] = [];
      let entries: { item: Item; owner: string | null; label?: string }[];
      try {
        if (atSharedList) {
          // Folders shared with you that you're allowed to add to.
          const { items } = await ctx.drive.incoming();
          entries = items.filter((i) => i.type === "folder" && !i.broken && i.perms & P_WRITE && !exclude.has(i.id))
            .map((i) => ({ item: i, owner: i.ownerEmail, label: `from ${i.ownerName || i.ownerEmail}` }));
        } else {
          all = await ctx.drive.list(here.id);
          entries = all.filter((f) => f.type === "folder" && !exclude.has(f.id) && !f.broken).map((i) => ({ item: i, owner }));
        }
      } catch (e: any) { clear(body).append(h("div", { class: "alert error" }, e.message)); return; }
      const tab = (p: Place) => h("button", { class: `btn small${trail[0].id === p.id ? " primary" : ""}`, onclick: () => show(null, [p]) }, p.id === "shared" ? icon("users") : icon("drive"), p.name);
      clear(body).append(h("div", null,
        h("div", { class: "row gap" }, tab(MINE), tab(SHARED)),
        h("div", { class: "crumbs small" }, trail.map((t, i) => [i ? " / " : "", h("button", { class: "link-btn", onclick: () => show(i === 0 ? null : owner, trail.slice(0, i + 1)) }, t.name)])),
        h("ul", { class: "files compact" }, entries.length ? entries.map((e) => h("li", { class: "file" },
          h("button", { class: "file-main", onclick: () => show(e.owner, [...trail, { id: e.item.id, name: e.item.meta.name }]) },
            icon("folder", "icon file-icon folder"),
            h("span", { class: "file-text" }, h("span", { class: "file-name" }, e.item.meta.name), e.label ? h("span", { class: "file-sub" }, e.label) : null))))
          : h("li", { class: "muted pad" }, atSharedList ? "No shared folders you can add to. You need Write permission on a shared folder." : "No folders here")),
        owner && !atSharedList ? h("p", { class: "hint" }, `This folder belongs to ${owner}.`) : null,
        h("div", { class: "actions" },
          h("button", { class: "btn", onclick: () => close() }, "Cancel"),
          h("button", { class: "btn primary", disabled: atSharedList, onclick: () => { result = { id: here.id, names: all.map((x) => x.meta.name), owner }; close(); } }, actionLabel)),
      ));
    };
    show(start.owner, start.trail.length ? start.trail : [MINE]);
  });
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
