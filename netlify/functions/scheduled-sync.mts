import type { Config } from "@netlify/functions";
import { runSync } from "../lib/xero.mts";
import { xeroStatus } from "../lib/xero.mts";

// Pulls Xero Projects every 4 hours (UTC 00,04,08,12,16,20 = NZDT 13,17,21,01,05,09).
export default async () => {
  const s = await xeroStatus();
  if (!s.configured || !s.connected) { console.log("Xero not connected; skipping sync"); return; }
  try {
    const n = await runSync();
    console.log(`Synced ${n} Xero projects`);
  } catch (e) {
    console.error("Xero sync failed", e);
  }
};

export const config: Config = { schedule: "0 */4 * * *" };
