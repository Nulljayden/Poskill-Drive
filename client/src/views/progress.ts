// The floating panel that shows uploads, zipping, extracting and copying as they run.
import { formatBytes, h, icon } from "../ui";

export interface Task {
  signal: AbortSignal;
  progress: (done: number, total: number) => void;
  status: (text: string) => void;
  done: (text?: string) => void;
  fail: (message: string) => void;
}

let panel: { el: HTMLElement; list: HTMLElement } | null = null;
let running = 0, failed = false, hideTimer: any;

// Once everything has finished (and nothing failed), the panel closes itself after a few seconds.
function settle() {
  clearTimeout(hideTimer);
  if (running > 0 || failed || !panel) return;
  const p = panel;
  hideTimer = setTimeout(() => { if (running === 0 && !failed && !p.el.matches(":hover")) { p.el.remove(); document.body.classList.remove("has-activity"); } }, 5000);
}

export function task(name: string, firstStatus = "Encrypting…"): Task {
  if (!panel || !document.body.contains(panel.el)) {
    const list = h("div", { class: "uploads-list" });
    const el = h("div", { class: "uploads" }, h("div", { class: "uploads-head" }, h("strong", null, "Activity"), h("button", { class: "icon-btn", "aria-label": "Close activity", onclick: () => { el.remove(); document.body.classList.remove("has-activity"); } }, icon("close"))), list);
    document.body.appendChild(el);
    document.body.classList.add("has-activity");
    panel = { el, list };
    failed = false;
  }
  running++;
  clearTimeout(hideTimer);
  let finished = false;
  const finish = (bad: boolean) => { if (finished) return; finished = true; running--; if (bad) failed = true; settle(); };
  const ctl = new AbortController();
  const bar = h("div", { class: "bar-fill" });
  const status = h("span", { class: "file-sub" }, firstStatus);
  const cancel = h("button", { class: "link-btn", onclick: () => ctl.abort() }, "Cancel");
  panel.list.prepend(h("div", { class: "upload" }, h("div", { class: "row between" }, h("span", { class: "file-name" }, name), cancel), h("div", { class: "bar" }, bar), status));
  return {
    signal: ctl.signal,
    progress: (d, t) => { const p = t ? Math.round((d / t) * 100) : 100; setWidth(bar, p); status.textContent = `${p}% · ${formatBytes(d)} of ${formatBytes(t)}`; },
    status: (text) => { status.textContent = text; },
    done: (text = "Encrypted and uploaded") => { setWidth(bar, 100); status.textContent = text; cancel.remove(); finish(false); },
    fail: (m) => { bar.classList.add("error"); status.textContent = m; cancel.remove(); finish(m !== "Cancelled"); },
  };
}

// CSP forbids inline styles, so progress widths use a CSS class per 5% step.
function setWidth(el: HTMLElement, pct: number) {
  el.className = el.className.replace(/\bp\d+\b/g, "").trim() + ` p${Math.round(pct / 5) * 5}`;
}
