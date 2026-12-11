import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import type { Context } from "@netlify/functions";
import { getJSON, setJSON } from "./store.mts";

const COOKIE = "mdb_session";
const DAYS = 30;

// Signing key for session cookies: SESSION_SECRET if set, otherwise generated once and kept in Blobs.
let cached: string | null = null;
async function secret() {
  if (cached) return cached;
  const env = Netlify.env.get("SESSION_SECRET");
  if (env && env.length >= 32) return (cached = env);
  let s = await getJSON<string | null>("auth/secret", null);
  if (!s) { s = randomBytes(48).toString("base64url"); await setJSON("auth/secret", s); }
  return (cached = s);
}
const sign = async (v: string) => createHmac("sha256", await secret()).update(v).digest("base64url");

function same(a: Buffer, b: Buffer) {
  return a.length === b.length && timingSafeEqual(a, b);
}

export const passwordConfigured = () => !!Netlify.env.get("APP_PASSWORD");

export function checkPassword(given: unknown) {
  const want = Netlify.env.get("APP_PASSWORD");
  if (!want || typeof given !== "string") return false; // fail closed if not configured
  const h = (s: string) => createHmac("sha256", "pw").update(s).digest();
  return same(h(given), h(want));
}

export async function startSession(context: Context) {
  const expires = new Date(Date.now() + DAYS * 864e5);
  const v = String(expires.getTime());
  context.cookies.set({ name: COOKIE, value: `${v}.${await sign(v)}`, httpOnly: true, secure: true, sameSite: "Lax", path: "/", expires });
}

export function endSession(context: Context) {
  context.cookies.delete({ name: COOKIE, path: "/" });
}

export async function isAuthed(context: Context) {
  const c = context.cookies.get(COOKIE);
  if (!c) return false;
  const [v, s] = c.split(".");
  if (!v || !s) return false;
  if (!same(Buffer.from(await sign(v)), Buffer.from(s))) return false;
  return Number(v) > Date.now();
}
