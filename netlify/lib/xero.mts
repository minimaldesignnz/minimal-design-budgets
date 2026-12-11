import { getJSON, setJSON, del, saveProjects, slug, type Settings } from "./store.mts";

const SCOPES = "offline_access projects.read accounting.contacts.read accounting.invoices.read";
const TOKEN_KEY = "xero/token";

type Token = {
  access_token: string; refresh_token: string; expires_at: number;
  tenantId: string; tenantName: string; connectedAt: string;
};

function creds() {
  const id = Netlify.env.get("XERO_CLIENT_ID");
  const secret = Netlify.env.get("XERO_CLIENT_SECRET");
  if (!id || !secret) throw new Error("Xero app keys are not set yet (XERO_CLIENT_ID / XERO_CLIENT_SECRET).");
  return { id, secret };
}
export const xeroConfigured = () => !!(Netlify.env.get("XERO_CLIENT_ID") && Netlify.env.get("XERO_CLIENT_SECRET"));
export const redirectUri = (origin: string) => `${origin}/api/xero/callback`;

export function authUrl(origin: string, state: string) {
  const p = new URLSearchParams({ response_type: "code", client_id: creds().id, redirect_uri: redirectUri(origin), scope: SCOPES, state });
  return `https://login.xero.com/identity/connect/authorize?${p}`;
}

async function tokenRequest(body: Record<string, string>) {
  const { id, secret } = creds();
  const r = await fetch("https://identity.xero.com/connect/token", {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e: any = new Error(j.error === "invalid_grant" ? "Xero connection has expired. Please reconnect Xero." : `Xero sign-in failed (${j.error || r.status}).`);
    e.code = j.error;
    throw e;
  }
  return j as { access_token: string; refresh_token: string; expires_in: number };
}

export async function exchangeCode(code: string, origin: string) {
  const t = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri(origin) });
  const r = await fetch("https://api.xero.com/connections", { headers: { Authorization: `Bearer ${t.access_token}` } });
  const conns: any[] = r.ok ? await r.json() : [];
  const org = conns.find(c => /minimal design/i.test(c.tenantName)) || conns[0];
  if (!org) throw new Error("No Xero organisation was authorised.");
  const tok: Token = {
    access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Date.now() + (t.expires_in - 60) * 1000,
    tenantId: org.tenantId, tenantName: org.tenantName, connectedAt: new Date().toISOString(),
  };
  await setJSON(TOKEN_KEY, tok);
  return tok;
}

export async function xeroStatus() {
  const t = await getJSON<Token | null>(TOKEN_KEY, null);
  return { configured: xeroConfigured(), connected: !!t, tenantName: t?.tenantName ?? null, connectedAt: t?.connectedAt ?? null };
}

export async function disconnect() {
  const t = await getJSON<Token | null>(TOKEN_KEY, null);
  if (t && xeroConfigured()) {
    const { id, secret } = creds();
    await fetch("https://identity.xero.com/connect/revocation", {
      method: "POST",
      headers: { Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: t.refresh_token }),
    }).catch(() => {});
  }
  await del(TOKEN_KEY);
}

async function accessToken(): Promise<Token> {
  const t = await getJSON<Token | null>(TOKEN_KEY, null);
  if (!t) throw new Error("Xero is not connected.");
  if (Date.now() < t.expires_at) return t;
  try {
    const n = await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token });
    const u: Token = { ...t, access_token: n.access_token, refresh_token: n.refresh_token || t.refresh_token, expires_at: Date.now() + (n.expires_in - 60) * 1000 };
    await setJSON(TOKEN_KEY, u); // Xero rotates refresh tokens: always keep the newest
    return u;
  } catch (e: any) {
    if (e.code === "invalid_grant") await del(TOKEN_KEY);
    throw e;
  }
}

async function api(url: string) {
  const t = await accessToken();
  const r = await fetch(url, { headers: { Authorization: `Bearer ${t.access_token}`, "xero-tenant-id": t.tenantId, Accept: "application/json" } });
  if (r.status === 429) throw new Error("Xero rate limit reached. Try again later.");
  if (!r.ok) throw new Error(`Xero returned ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json() as Promise<any>;
}

const amt = (a: any) => (a && a.value != null ? Number(a.value) : 0);
// Xero's "cost to you" (staff time at Projects staff cost rates + expenses), if the API returns it
const COST_KEYS = ["totalCost", "costAmount", "totalCostAmount", "cost"];
const costOf = (o: any): number | null => {
  for (const k of COST_KEYS) if (o && o[k] != null) return typeof o[k] === "object" ? amt(o[k]) : Number(o[k]) || 0;
  return null;
};

/** Pull in-progress Xero Projects and store them. */
export async function runSync() {
  const lock = await getJSON<number>("sync/lock", 0);
  if (Date.now() - lock < 90_000) throw new Error("A sync is already running. Try again in a minute.");
  await setJSON("sync/lock", Date.now());
  try {
    let page = 1, pages = 1;
    const items: any[] = [];
    do {
      const r = await api(`https://api.xero.com/projects.xro/2.0/Projects?states=INPROGRESS&pageSize=100&page=${page}`);
      items.push(...(r.items || []));
      pages = r.pagination?.pageCount || 1;
      page++;
    } while (page <= pages && page <= 20);

    const ids = [...new Set(items.map(p => p.contactId).filter(Boolean))] as string[];
    const names: Record<string, string> = await getJSON<Record<string, string>>("xero/contacts", {});
    const missing = ids.filter(id => !names[id]);
    for (let i = 0; i < missing.length; i += 50) {
      const r = await api(`https://api.xero.com/api.xro/2.0/Contacts?IDs=${missing.slice(i, i + 50).join(",")}`);
      for (const c of r.Contacts || []) names[c.ContactID] = c.Name;
    }
    if (missing.length) await setJSON("xero/contacts", names);

    // Leave out internal projects (our own companies as the client)
    const internal = (n: string) => /^minimal\s+(architects|design)\b/i.test((n || "").trim());
    for (let i = items.length - 1; i >= 0; i--) if (internal(names[items[i].contactId])) items.splice(i, 1);

    // Task breakdown per project, to separate out-of-scope "extra" tasks
    // Task lists are cached and only re-fetched when a project's totals change, to save Xero requests
    const sig = (p: any) => [amt(p.estimate), amt(p.totalTaskAmount), amt(p.totalExpenseAmount), p.minutesLogged, amt(p.totalInvoiced), amt(p.totalToBeInvoiced)].join("|");
    const cache = await getJSON<Record<string, { sig: string; items: any[]; mins?: Record<string, number> }>>("xero/tasks", {});
    const tasksBy: Record<string, any[]> = {};
    const fresh: Record<string, { sig: string; items: any[]; mins?: Record<string, number> }> = {};
    const minsBy: Record<string, Record<string, number>> = {};
    for (const p of items) {
      const k = sig(p), c = cache[p.projectId];
      if (c && c.sig === k && c.mins) { tasksBy[p.projectId] = c.items; minsBy[p.projectId] = c.mins; fresh[p.projectId] = c; continue; }
      try {
        const r = await api(`https://api.xero.com/projects.xro/2.0/Projects/${p.projectId}/Tasks?pageSize=100`);
        tasksBy[p.projectId] = r.items || [];
        // Time entries: minutes per staff member, for cost to you
        const mins: Record<string, number> = {};
        let tp = 1, tps = 1;
        do {
          const t = await api(`https://api.xero.com/projects.xro/2.0/Projects/${p.projectId}/Time?pageSize=500&page=${tp}`);
          for (const e of t.items || []) if (e.userId) mins[e.userId] = (mins[e.userId] || 0) + (e.duration || 0);
          tps = t.pagination?.pageCount || 1; tp++;
        } while (tp <= tps && tp <= 20);
        minsBy[p.projectId] = mins;
        fresh[p.projectId] = { sig: k, items: tasksBy[p.projectId], mins };
      } catch (e) { console.error("Tasks failed for", p.name, e); }
    }
    await setJSON("xero/tasks", fresh);
    // Staff names for the cost-rate list
    try {
      const u = await api(`https://api.xero.com/projects.xro/2.0/projectsusers?pageSize=100`);
      const staff = (u.items || []).map((x: any) => ({ id: x.userId, name: x.name || x.email || x.userId }));
      if (staff.length) await setJSON("xero/staff", staff);
    } catch (e) { console.error("Staff list failed", e); }
    const isExtra = (n: string) => /extra/i.test(n || "");

    const used = new Set<string>();
    const list = items.map(p => {
      const tl = tasksBy[p.projectId];
      const ex = (tl || []).filter(t => isExtra(t.name));
      // Written off = time on non-chargeable or $0-rate tasks, valued at the project's average charge-out rate
      const isWO = (t: any) => t.chargeType === "NON_CHARGEABLE" || amt(t.rate) === 0;
      const woMin = (tl || []).filter(isWO).reduce((a, t) => a + (t.totalMinutes || 0), 0);
      const paidTime = (tl || []).filter(t => !isWO(t) && t.chargeType === "TIME" && (t.totalMinutes || 0) > 0);
      const pm = paidTime.reduce((a, t) => a + t.totalMinutes, 0);
      const woRate = pm > 0 ? paidTime.reduce((a, t) => a + amt(t.totalAmount), 0) / (pm / 60) : null;
      // Quoted value of extra tasks: fixed price, or estimated hours x rate; falls back to the amount logged
      const quoteOf = (t: any) => {
        const rate = amt(t.rate);
        const q = t.chargeType === "FIXED" ? rate : t.chargeType === "TIME" ? ((t.estimateMinutes || 0) / 60) * rate : 0;
        return q > 0 ? q : amt(t.totalAmount);
      };
      const extrasQuoted = ex.reduce((sum, t) => sum + quoteOf(t), 0);
      let id = slug(String(p.name || p.projectId));
      while (used.has(id)) id += "-2";
      used.add(id);
      return {
        id, name: String(p.name || "").slice(0, 200), client: names[p.contactId] || "",
        // Budget = the quoted fee: Xero's estimate minus whatever was added to it for extra tasks
        budget: Math.max(0, amt(p.estimate) - extrasQuoted), estimate: amt(p.estimate), tasks: amt(p.totalTaskAmount), invoiced: amt(p.totalInvoiced),
        uninv: amt(p.totalToBeInvoiced), contr: amt(p.totalExpenseAmount),
        hours: p.minutesLogged != null ? Math.round(p.minutesLogged / 6) / 10 : null,
        deadline: p.deadlineUtc ? String(p.deadlineUtc).slice(0, 10) : null,
        xeroId: p.projectId ?? null,
        minsByUser: minsBy[p.projectId] || null,
        extrasQuoted: Math.round(extrasQuoted * 100) / 100,
        // Deposit invoiced but not yet used up by a progress invoice
        depositHeld: p.deposit != null ? Math.max(0, amt(p.deposit) - amt(p.depositApplied)) : null,
        extras: ex.reduce((a, t) => a + amt(t.totalAmount), 0),
        extrasUninv: ex.reduce((a, t) => a + amt(t.amountToBeInvoiced), 0),
        woHours: Math.round(woMin / 6) / 10,
        woRate: woRate != null ? Math.round(woRate) : null,
        writeoff: woRate != null ? Math.round((woMin / 60) * woRate) : null,
        taskList: tl ? tl.slice(0, 80).map(t => ({ n: String(t.name || "").slice(0, 120), a: amt(t.totalAmount), u: amt(t.amountToBeInvoiced), w: isWO(t), h: Math.round((t.totalMinutes || 0) / 6) / 10, q: Math.round(quoteOf(t) * 100) / 100 })) : undefined,
      };
    });
    // Remember which fields Xero returns, to check where cost figures live
    if (items[0]) {
      const s = await getJSON<Settings>("settings", { risk: 80 });
      const t0 = Object.values(tasksBy).find(t => t.length)?.[0];
      await setJSON("settings", { ...s, xeroFields: [...Object.keys(items[0]).map(k => "project." + k), ...Object.keys(t0 || {}).map(k => "task." + k)] });
    }
    return await saveProjects(list, "Xero");
  } catch (e: any) {
    const s = await getJSON<Settings>("settings", { risk: 80 });
    await setJSON("settings", { ...s, lastError: String(e.message || e), lastErrorAt: new Date().toISOString() });
    throw e;
  } finally {
    await setJSON("sync/lock", 0);
  }
}

/** All sales invoices for the client(s) matching a name; the page matches them to the project by reference. */
export async function clientInvoices(client: string) {
  const terms = [...new Set([client.split(/\s[&\-–]\s|,/)[0].trim(), client.trim()])].filter(t => t.length >= 3);
  let ids: string[] = [];
  for (const t of terms) {
    const r = await api(`https://api.xero.com/api.xro/2.0/Contacts?searchTerm=${encodeURIComponent(t.slice(0, 60))}&summaryOnly=true`);
    ids = (r.Contacts || []).map((c: any) => c.ContactID);
    if (ids.length) break;
  }
  if (!ids.length) return [];
  const out: any[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await api(`https://api.xero.com/api.xro/2.0/Invoices?ContactIDs=${ids.slice(0, 20).join(",")}&Statuses=AUTHORISED,PAID&page=${page}`);
    const list = (r.Invoices || []).filter((i: any) => i.Type === "ACCREC");
    out.push(...list);
    if ((r.Invoices || []).length < 100) break;
  }
  const d = (v: any) => (v ? String(v).slice(0, 10) : null);
  return out.map(i => ({
    number: i.InvoiceNumber, date: d(i.DateString), due: d(i.DueDateString), ref: i.Reference || "",
    net: Number(i.SubTotal) || 0, total: Number(i.Total) || 0, paid: Number(i.AmountPaid) || 0, owing: Number(i.AmountDue) || 0, status: i.Status,
  }));
}

/** Raw Xero data for one project (by part of its name), to check field names and values. */
export async function debugProject(q: string) {
  const r = await api(`https://api.xero.com/projects.xro/2.0/Projects?states=INPROGRESS&pageSize=100`);
  const p = (r.items || []).find((x: any) => String(x.name).toLowerCase().includes(q.toLowerCase()));
  if (!p) return { error: "No in-progress project matches " + q, names: (r.items || []).map((x: any) => x.name) };
  const tasks = await api(`https://api.xero.com/projects.xro/2.0/Projects/${p.projectId}/Tasks?pageSize=100`);
  let time: any = null;
  try { time = await api(`https://api.xero.com/projects.xro/2.0/Projects/${p.projectId}/Time?pageSize=3`); } catch (e: any) { time = { error: String(e.message || e) }; }
  return { project: p, tasks: tasks.items || [], timeSample: time?.items ?? time };
}
