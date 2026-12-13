// Looks people and groups up in the SSO provider's user directory, so files can be shared with
// people who have never signed in to the drive, and with whole groups.
// Only names, emails and group membership are read. Nothing is ever written to the provider.
import { getInstance } from "./instance.ts";
import { httpError } from "./access.ts";

export interface DirUser { name: string; email: string }
export interface DirGroup { id: string; name: string; memberCount: number | null }

const TIMEOUT = 8000;

async function getJson(url: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT), headers: { Accept: "application/json", ...(init.headers ?? {}) } });
  if (res.status === 401 || res.status === 403) throw httpError(502, "The SSO directory refused the request. Check the token / permissions in Admin → SSO directory.");
  if (!res.ok) throw httpError(502, `The SSO directory answered ${res.status}.`);
  return res.json();
}

const clean = (u: { name?: string; email?: string }): DirUser | null =>
  u.email ? { name: String(u.name || u.email), email: String(u.email).toLowerCase() } : null;

// ---------- Authentik ----------
function authentik() {
  const i = getInstance();
  const base = (i.directoryUrl || new URL(i.oidcIssuer).origin).replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${i.directoryToken}` };
  return {
    async users(q: string): Promise<DirUser[]> {
      const r = await getJson(`${base}/api/v3/core/users/?search=${encodeURIComponent(q)}&is_active=true&page_size=20`, { headers });
      return r.results.map(clean).filter(Boolean);
    },
    async groups(q: string): Promise<DirGroup[]> {
      const r = await getJson(`${base}/api/v3/core/groups/?search=${encodeURIComponent(q)}&include_users=false&page_size=20`, { headers });
      return r.results.map((g: any) => ({ id: String(g.pk), name: String(g.name), memberCount: Array.isArray(g.users) ? g.users.length : null }));
    },
    async members(groupId: string): Promise<DirUser[]> {
      const out: DirUser[] = [];
      for (let page = 1; page <= 50; page++) {
        const r = await getJson(`${base}/api/v3/core/users/?groups_by_pk=${encodeURIComponent(groupId)}&is_active=true&page_size=200&page=${page}`, { headers });
        out.push(...r.results.map(clean).filter(Boolean));
        if (!r.pagination?.next) break;
      }
      return out;
    },
  };
}

// ---------- Keycloak (uses the drive's own client with a service account) ----------
let kcToken: { key: string; value: string; exp: number } | null = null;
function keycloak() {
  const i = getInstance();
  const m = i.oidcIssuer.replace(/\/+$/, "").match(/^(.*)\/realms\/([^/]+)$/);
  if (!m) throw httpError(400, "The SSO issuer URL doesn't look like a Keycloak realm (…/realms/<name>).");
  const admin = `${m[1]}/admin/realms/${m[2]}`;
  const auth = async () => {
    const cacheKey = `${i.oidcIssuer} ${i.oidcClientId}`;
    if (kcToken && kcToken.key === cacheKey && kcToken.exp > Date.now()) return { Authorization: `Bearer ${kcToken.value}` };
    const body = new URLSearchParams({ grant_type: "client_credentials", client_id: i.oidcClientId, client_secret: i.oidcClientSecret });
    const r = await getJson(`${i.oidcIssuer.replace(/\/+$/, "")}/protocol/openid-connect/token`, { method: "POST", body });
    kcToken = { key: cacheKey, value: r.access_token, exp: Date.now() + (Number(r.expires_in) || 60) * 1000 - 10_000 };
    return { Authorization: `Bearer ${kcToken.value}` };
  };
  const kcUser = (u: any) => clean({ name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username, email: u.email });
  const flatten = (gs: any[]): any[] => gs.flatMap((g) => [g, ...flatten(g.subGroups ?? [])]);
  return {
    async users(q: string) {
      const r = await getJson(`${admin}/users?search=${encodeURIComponent(q)}&max=20&enabled=true&briefRepresentation=true`, { headers: await auth() });
      return r.map(kcUser).filter(Boolean) as DirUser[];
    },
    async groups(q: string) {
      const r = await getJson(`${admin}/groups?search=${encodeURIComponent(q)}&max=20`, { headers: await auth() });
      const ql = q.toLowerCase();
      return flatten(r).filter((g) => String(g.name).toLowerCase().includes(ql)).map((g) => ({ id: String(g.id), name: String(g.path ?? g.name), memberCount: null }));
    },
    async members(groupId: string) {
      const out: DirUser[] = [];
      for (let first = 0; first < 10000; first += 500) {
        const r = await getJson(`${admin}/groups/${encodeURIComponent(groupId)}/members?first=${first}&max=500&briefRepresentation=true`, { headers: await auth() });
        out.push(...(r.map(kcUser).filter(Boolean) as DirUser[]));
        if (r.length < 500) break;
      }
      return out;
    },
  };
}

function provider() {
  const p = getInstance().directoryProvider;
  if (p === "authentik") return authentik();
  if (p === "keycloak") return keycloak();
  return null;
}

export const directoryEnabled = () => getInstance().directoryProvider !== "none";

export async function searchDirectory(q: string): Promise<{ users: DirUser[]; groups: DirGroup[] }> {
  const p = provider();
  if (!p) return { users: [], groups: [] };
  const [users, groups] = await Promise.all([p.users(q), p.groups(q)]);
  return { users, groups };
}

export async function groupMembers(groupId: string): Promise<DirUser[]> {
  const p = provider();
  if (!p) throw httpError(400, "No SSO directory is connected.");
  return p.members(groupId);
}

/** Used by the Admin page's "Test" button. */
export async function testDirectory(): Promise<string> {
  const p = provider();
  if (!p) return "Directory search is off.";
  const { users, groups } = await searchDirectory("a");
  return `Connected. A test search found ${users.length} people and ${groups.length} groups.`;
}
