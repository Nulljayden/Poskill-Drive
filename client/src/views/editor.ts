// A plain-text editor for notes, configs, code, CSV, Markdown… Decrypts the file here, and on save
// encrypts the new text and replaces the file's contents (same file, so shares and links keep working).
import { Drive, fetchFile, mimeFor, type Item } from "../drive";
import { confirmDialog, h, icon, modal, toast } from "../ui";

const TEXT_EXT = new Set(("txt text md markdown csv tsv json jsonc json5 yaml yml toml ini conf cfg cnf env properties xml html htm css scss less " +
  "js mjs cjs ts tsx jsx vue svelte py rb go rs java kt kts swift c h cc cpp hpp cs php pl lua r sql sh bash zsh fish ps1 bat cmd " +
  "log srt vtt tex bib rst adoc org svg gitignore gitattributes dockerignore editorconfig dockerfile makefile gradle nginx service " +
  "plist reg nfo diff patch").split(" "));
const MAX_EDIT = 20 * 1024 * 1024;

export function isEditable(it: { type: string; meta: { name: string; mime?: string; size?: number } }) {
  if (it.type !== "file" || (it.meta.size ?? 0) > MAX_EDIT) return false;
  const name = it.meta.name.toLowerCase();
  const ext = name.includes(".") ? name.split(".").pop()! : name; // "Dockerfile", "Makefile"
  const mime = it.meta.mime ?? "";
  return TEXT_EXT.has(ext) || mime.startsWith("text/") || /json|xml|yaml|javascript/.test(mime);
}

export interface EditorOpts {
  drive: Drive;
  item: Item;
  canWrite: boolean;
  onSaved: () => void;
  saveCopy: (text: string, name: string) => Promise<void>;
}

export async function openEditor(o: EditorOpts) {
  const { item } = o;
  let parts: Uint8Array[];
  try {
    toast(`Decrypting ${item.meta.name}…`);
    await o.drive.refresh(item);
    parts = await fetchFile(item, (i) => `/api/files/${item.id}/chunks/${i}`);
  } catch (e: any) { return toast(`Could not open: ${e.message}`, "error"); }
  let text: string;
  try {
    // Keep a byte-order mark if the file has one, so saving doesn't change anything you didn't touch.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await new Blob(parts as BlobPart[]).arrayBuffer());
  } catch {
    return toast("This file isn't plain text (UTF-8), so it can't be edited here.", "error");
  }

  let saved = text;
  let base = item.updatedAt;
  const area = h("textarea", { class: "editor-text", spellcheck: "false", autocapitalize: "off", autocomplete: "off", wrap: "off", readonly: !o.canWrite, "aria-label": `Contents of ${item.meta.name}` }) as HTMLTextAreaElement;
  area.value = text;
  const status = h("span", { class: "file-sub editor-status" });
  const pos = h("span", { class: "file-sub" });
  const saveBtn = h("button", { class: "btn primary", onclick: () => save() }, "Save") as HTMLButtonElement;
  const wrapBtn = h("button", { class: "btn", "aria-pressed": "false", onclick: () => {
    const on = area.getAttribute("wrap") === "off";
    area.setAttribute("wrap", on ? "soft" : "off");
    wrapBtn.setAttribute("aria-pressed", String(on));
    localStorage.setItem("poskill:wrap", on ? "1" : "0");
  } }, "Wrap") as HTMLButtonElement;
  if (localStorage.getItem("poskill:wrap") === "1") { area.setAttribute("wrap", "soft"); wrapBtn.setAttribute("aria-pressed", "true"); }

  const dirty = () => area.value !== saved;
  const update = () => {
    status.textContent = !o.canWrite ? "View only" : dirty() ? "Unsaved changes" : "Saved";
    status.classList.toggle("unsaved", dirty());
    saveBtn.disabled = !o.canWrite || !dirty();
    const before = area.value.slice(0, area.selectionStart);
    const line = before.split("\n").length;
    pos.textContent = `Line ${line}, column ${before.length - before.lastIndexOf("\n")} · ${area.value.split("\n").length} lines`;
  };
  area.addEventListener("input", update);
  area.addEventListener("keyup", update);
  area.addEventListener("click", update);
  area.addEventListener("keydown", (e) => {
    if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && o.canWrite) {
      e.preventDefault();
      area.setRangeText("\t", area.selectionStart, area.selectionEnd, "end");
      update();
    }
  });

  const onKey = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); save(); }
    if (e.key === "Escape" && !document.querySelector(".overlay")) close();
  };
  const onLeave = (e: BeforeUnloadEvent) => { if (dirty()) { e.preventDefault(); e.returnValue = ""; } };

  const el = h("div", { class: "editor", role: "dialog", "aria-modal": "true", "aria-label": `Editing ${item.meta.name}` },
    h("div", { class: "editor-head" },
      h("button", { class: "icon-btn", "aria-label": "Close editor", onclick: () => close() }, icon("back")),
      h("div", { class: "editor-title" }, h("strong", null, item.meta.name), status),
      h("div", { class: "row gap" }, wrapBtn, o.canWrite ? saveBtn : null)),
    area,
    h("div", { class: "editor-foot" }, pos, h("span", { class: "file-sub" }, o.canWrite ? "Ctrl/⌘ + S to save · encrypted on this device before upload" : "")));
  document.body.appendChild(el);
  document.addEventListener("keydown", onKey);
  window.addEventListener("beforeunload", onLeave);
  update();
  area.focus();
  area.setSelectionRange(0, 0);

  let saving = false;
  async function save(force = false) {
    if (!o.canWrite || saving || (!dirty() && !force)) return;
    saving = true; saveBtn.disabled = true; status.textContent = "Encrypting and saving…";
    const value = area.value;
    try {
      await o.drive.replaceContents(item, new Blob([value], { type: item.meta.mime || mimeFor(item.meta.name) }), force ? undefined : base);
      saved = value; base = item.updatedAt;
      toast("Saved");
      o.onSaved();
    } catch (e: any) {
      if (e.status === 409) conflict(value);
      else toast(`Not saved: ${e.message}`, "error");
    } finally {
      saving = false; update();
    }
  }

  function conflict(value: string) {
    const close = modal("Someone else changed this file", [
      h("p", null, "This file was changed (or renamed) after you opened it. What do you want to do with your version?"),
      h("div", { class: "actions" },
        h("button", { class: "btn", onclick: () => close() }, "Cancel"),
        h("button", { class: "btn", onclick: async () => {
          close();
          const dot = item.meta.name.lastIndexOf(".");
          const name = dot > 0 ? `${item.meta.name.slice(0, dot)} (my copy)${item.meta.name.slice(dot)}` : `${item.meta.name} (my copy)`;
          try { await o.saveCopy(value, name); saved = value; update(); toast(`Saved as ${name}`); } catch (e: any) { toast(e.message, "error"); }
        } }, "Save as a copy"),
        h("button", { class: "btn danger", onclick: () => { close(); save(true); } }, "Overwrite theirs")),
    ]);
  }

  async function close() {
    if (dirty() && !(await confirmDialog("Discard changes?", "You have unsaved changes. Close without saving?", "Discard", true))) return;
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("beforeunload", onLeave);
    el.remove();
  }
}
