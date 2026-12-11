import type { Config, Context } from "@netlify/functions";
import { randomBytes } from "node:crypto";
import { checkPassword, isAuthed, startSession, endSession, passwordConfigured } from "../lib/auth.mts";
import { getJSON, setJSON, saveProjects, slug, type Project, type Edit, type Settings, type History } from "../lib/store.mts";
import { authUrl, exchangeCode, xeroStatus, disconnect, runSync, clientInvoices, debugProject } from "../lib/xero.mts";
import { SEED_PROJECTS, SEED_HISTORY } from "../lib/seed.mts";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const redirect = (to: string) => new Response(null, { status: 302, headers: { Location: to, "cache-control": "no-store" } });
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

async function allData() {
  let projects = await getJSON<Project[] | null>("projects", null);
  if (projects === null) { // first run: start from the sheet figures
    projects = SEED_PROJECTS as Project[];
    await setJSON("projects", projects);
    await setJSON("history", SEED_HISTORY);
    await setJSON("settings", { risk: 80, lastSync: "2026-12-10T22:53:00.000Z", source: "Google Sheet (initial import)" });
  }
  const [edits, history, settings, xero, staff] = await Promise.all([
    getJSON<Record<string, Edit>>("edits", {}),
    getJSON<History>("history", {}),
    getJSON<Settings>("settings", { risk: 80 }),
    xeroStatus(),
    getJSON<{ id: string; name: string }[]>("xero/staff", []),
  ]);
  return { projects, edits, history, settings, xero, staff };
}

export default async (req: Request, context: Context) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api/, "");
  const m = req.method;

  try {
    if (path === "/login" && m === "POST") {
      const body: any = await req.json().catch(() => ({}));
      if (!passwordConfigured()) return json({ error: "No team password set yet. Add APP_PASSWORD in Netlify → Project configuration → Environment variables, then redeploy." }, 503);
      if (!checkPassword(body.password)) {
        await new Promise(r => setTimeout(r, 900)); // slow down guessing
        return json({ error: "Wrong password" }, 401);
      }
      await startSession(context);
      return json({ ok: true });
    }
    if (path === "/logout" && m === "POST") { endSession(context); return json({ ok: true }); }

    if (!(await isAuthed(context))) {
      return path.startsWith("/xero/") && m === "GET" ? redirect("/?login=1") : json({ error: "Please sign in" }, 401);
    }

    if (path === "/data" && m === "GET") return json(await allData());

    if (path === "/debug" && m === "GET") {
      return json(await debugProject(url.searchParams.get("project") || ""));
    }

    if (path.startsWith("/invoices/") && m === "GET") {
      const id = decodeURIComponent(path.slice(10));
      const proj = (await getJSON<Project[]>("projects", [])).find(p => p.id === id);
      if (!proj) return json({ error: "Project not found" }, 404);
      if (!proj.client) return json({ invoices: [] });
      return json({ invoices: await clientInvoices(proj.client) });
    }

    if (path.startsWith("/edits/") && m === "PUT") {
      const id = decodeURIComponent(path.slice(7));
      const b: any = await req.json();
      const edits = await getJSON<Record<string, Edit>>("edits", {});
      edits[id] = {
        budget: b.budget === null || b.budget === "" || b.budget === undefined ? null : Math.max(0, num(b.budget)),
        deposit: b.deposit === null || b.deposit === "" || b.deposit === undefined ? null : Math.max(0, num(b.deposit)),
        stage: String(b.stage || "").slice(0, 60),
        notes: String(b.notes || "").slice(0, 4000),
        archived: !!b.archived,
        updatedAt: new Date().toISOString(),
      };
      await setJSON("edits", edits);
      return json({ ok: true, edit: edits[id] });
    }

    if (path === "/settings" && m === "PUT") {
      const b: any = await req.json();
      const s = await getJSON<Settings>("settings", { risk: 80 });
      if (b.risk !== undefined) s.risk = Math.min(100, Math.max(1, Math.round(num(b.risk) || 80)));
      if (b.staffRates && typeof b.staffRates === "object") {
        const r: Record<string, number> = { ...(s.staffRates || {}) };
        for (const [k, v] of Object.entries(b.staffRates).slice(0, 100)) {
          if (v === "" || v === null) delete r[k]; else r[String(k).slice(0, 64)] = Math.max(0, num(v));
        }
        s.staffRates = r;
      }
      await setJSON("settings", s);
      return json({ ok: true, settings: s });
    }

    if (path === "/sync" && m === "POST") {
      // ?auto=1 comes from opening the page: only sync if the data is over 15 minutes old
      if (url.searchParams.get("auto")) {
        const st = await getJSON<Settings>("settings", { risk: 80 });
        const x = await xeroStatus();
        const age = st.lastSync ? Date.now() - Date.parse(st.lastSync) : Infinity;
        if (!x.connected || age < 15 * 60_000) return json({ ok: true, skipped: true });
      }
      const n = await runSync();
      return json({ ok: true, count: n, ...(await allData()) });
    }

    if (path === "/import" && m === "POST") {
      const b: any = await req.json();
      const rows: any[] = Array.isArray(b.rows) ? b.rows.slice(0, 1000) : [];
      const used = new Set<string>();
      const list = rows.filter(r => r && String(r.name || "").trim()).map(r => {
        let id = slug(String(r.name)); while (used.has(id)) id += "-2"; used.add(id);
        return { id, name: String(r.name).trim().slice(0, 200), client: String(r.client || "").slice(0, 200),
          budget: num(r.budget), tasks: num(r.tasks), invoiced: num(r.invoiced), uninv: num(r.uninv), contr: num(r.contr) };
      });
      if (!list.length) return json({ error: "No project rows found" }, 400);
      await saveProjects(list, "CSV import");
      return json({ ok: true, count: list.length, ...(await allData()) });
    }

    if (path === "/xero/connect" && m === "GET") {
      const state = randomBytes(16).toString("hex");
      context.cookies.set({ name: "mdb_oauth", value: state, httpOnly: true, secure: true, sameSite: "Lax", path: "/api/xero", expires: new Date(Date.now() + 600e3) });
      return redirect(authUrl(url.origin, state));
    }

    if (path === "/xero/callback" && m === "GET") {
      const state = context.cookies.get("mdb_oauth");
      context.cookies.delete({ name: "mdb_oauth", path: "/api/xero" });
      if (url.searchParams.get("error")) return redirect("/?xero=declined");
      const code = url.searchParams.get("code");
      if (!code || !state || state !== url.searchParams.get("state")) return redirect("/?xero=failed");
      await exchangeCode(code, url.origin);
      try { await runSync(); } catch { /* shown in the app from settings.lastError */ }
      return redirect("/?xero=connected");
    }

    if (path === "/xero/disconnect" && m === "POST") { await disconnect(); return json({ ok: true }); }

    return json({ error: "Not found" }, 404);
  } catch (e: any) {
    console.error(e);
    if (path === "/xero/callback") return redirect("/?xero=failed");
    return json({ error: String(e?.message || e) }, 500);
  }
};

export const config: Config = { path: "/api/*" };
