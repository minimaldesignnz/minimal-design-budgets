import { getStore } from "@netlify/blobs";

export type Project = {
  id: string; name: string; client: string;
  budget: number; tasks: number; invoiced: number; uninv: number; contr: number;
  hours?: number | null; deadline?: string | null; depositHeld?: number | null; estimate?: number; minsByUser?: Record<string, number> | null; extrasQuoted?: number; writeoff?: number | null; woHours?: number; woRate?: number | null; extras?: number; extrasUninv?: number; taskList?: { n: string; a: number; u: number; w?: boolean; h?: number; q?: number }[]; xeroId?: string | null; seen: string;
};
export type Edit = { budget: number | null; deposit?: number | null; stage: string; notes: string; archived: boolean; updatedAt?: string };
export type Settings = { risk: number; xeroFields?: string[]; staffRates?: Record<string, number>; lastSync?: string; source?: string; lastError?: string | null; lastErrorAt?: string | null };
// history: { "YYYY-MM-DD": { projectId: [budget, tasks, invoiced, uninv, contr] } }
export type History = Record<string, Record<string, number[]>>;

const store = () => getStore({ name: "budgets", consistency: "strong" });

export async function getJSON<T>(key: string, fallback: T): Promise<T> {
  const v = await store().get(key, { type: "json" });
  return (v ?? fallback) as T;
}
export async function setJSON(key: string, value: unknown) {
  await store().setJSON(key, value);
}
export async function del(key: string) {
  await store().delete(key);
}

export const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "project";

// NZ local date, used as the snapshot key
export function nzToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/** Save a fresh list of projects: updates current figures, keeps projects not in this list (flagged by `seen`), records today's snapshot. */
export async function saveProjects(list: Omit<Project, "seen">[], source: string) {
  const today = nzToday();
  const current = await getJSON<Project[]>("projects", []);
  const byId = new Map(current.map(p => [p.id, p]));
  const snap: Record<string, number[]> = {};
  for (const p of list) {
    byId.set(p.id, { ...p, seen: today });
    snap[p.id] = [p.budget, p.tasks, p.invoiced, p.uninv, p.contr];
  }
  await setJSON("projects", [...byId.values()]);
  const history = await getJSON<History>("history", {});
  history[today] = snap;
  await setJSON("history", history);
  const settings = await getJSON<Settings>("settings", { risk: 80 });
  await setJSON("settings", { ...settings, lastSync: new Date().toISOString(), source, lastError: null, lastErrorAt: null });
  return list.length;
}
