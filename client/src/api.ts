export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function request<T>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const init: RequestInit = { method, credentials: "same-origin", cache: "no-store", headers: { "X-Requested-With": "poskill", ...headers } };
  if (body instanceof Uint8Array) {
    (init.headers as any)["Content-Type"] = "application/octet-stream";
    init.body = body as unknown as BodyInit;
  } else if (body !== undefined) {
    (init.headers as any)["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).error ?? msg; } catch { /* not json */ }
    if (res.status === 401 && !url.startsWith("/api/public/")) window.dispatchEvent(new Event("poskill:signed-out"));
    throw new ApiError(res.status, msg);
  }
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("application/octet-stream")) return new Uint8Array(await res.arrayBuffer()) as T;
  return res.json();
}

export const api = {
  get: <T = any>(url: string, headers?: Record<string, string>) => request<T>("GET", url, undefined, headers),
  post: <T = any>(url: string, body?: unknown) => request<T>("POST", url, body ?? {}),
  put: <T = any>(url: string, body?: unknown) => request<T>("PUT", url, body),
  patch: <T = any>(url: string, body?: unknown) => request<T>("PATCH", url, body),
  del: <T = any>(url: string) => request<T>("DELETE", url),
};

export interface Me {
  id: string; email: string; name: string; isAdmin: boolean; hasKeys: boolean;
  usedBytes: number; quotaBytes: number; maxFileBytes: number; allowLinks: boolean; maxLinkDays: number; chunkSize: number;
}

export interface ApiNode {
  id: string; parentId: string | null; type: "file" | "folder"; encMeta: string; wrappedKey: string;
  size: number; chunkCount: number; createdAt: number; updatedAt: number;
}
