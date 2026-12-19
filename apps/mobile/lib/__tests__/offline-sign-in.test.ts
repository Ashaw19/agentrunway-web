/**
 * What the sign-in library does when the hour-long token has run out and the
 * phone has no signal, or the sign-in was refused. lib/auth-context.tsx and
 * lib/signed-in-user.ts are built on these answers: a library update that
 * changes them would sign the agent out offline. The real client, made-up tokens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";

vi.mock("../supabase", () => ({ supabase: {} }));
vi.mock("../mmkv", () => ({ storage: {} }));

import { isAuthOffline } from "../signed-in-user";

const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

async function openWithExpiredSignIn(fetch: () => Promise<Response>) {
  const kept = new Map<string, string>();
  const expired = Math.floor(Date.now() / 1000) - 10_000;
  kept.set("sb-demo-auth-token", JSON.stringify({
    access_token: `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub: "u1", exp: expired })}.x`,
    refresh_token: "r", expires_at: expired, expires_in: 3600, token_type: "bearer", user: { id: "u1" },
  }));
  const client = createClient("https://demo.supabase.co", "k", {
    auth: {
      persistSession: true, autoRefreshToken: false, detectSessionInUrl: false,
      storage: {
        getItem: async (k) => kept.get(k) ?? null,
        setItem: async (k, v) => void kept.set(k, v),
        removeItem: async (k) => void kept.delete(k),
      },
    },
    global: { fetch },
  });
  const events: string[] = [];
  client.auth.onAuthStateChange((event) => void events.push(event));
  const asked = client.auth.getSession();
  // The library keeps trying for up to 30 seconds before it answers.
  await vi.advanceTimersByTimeAsync(60_000);
  const answer = await asked;
  // Read as auth-context's savedSession does.
  const { storage, storageKey } = client.auth as unknown as { storage: { getItem: (k: string) => Promise<string | null> }; storageKey: string };
  return { answer, events, saved: await storage.getItem(storageKey) };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("opening the app on an expired sign-in", () => {
  it("with no signal: no session, said to be offline, the sign-in still on the phone, and no SIGNED_OUT", async () => {
    const { answer, events, saved } = await openWithExpiredSignIn(async () => { throw new TypeError("Network request failed"); });
    expect(answer.data.session).toBeNull();
    expect(isAuthOffline(answer.error)).toBe(true);
    expect(JSON.parse(saved!).user.id).toBe("u1");
    expect(events).not.toContain("SIGNED_OUT");
  });

  it("refused by the server: signed out for real", async () => {
    const { answer, events, saved } = await openWithExpiredSignIn(async () =>
      new Response(JSON.stringify({ code: "refresh_token_not_found", error_code: "refresh_token_not_found", msg: "Invalid Refresh Token: Refresh Token Not Found" }), {
        status: 400, headers: { "Content-Type": "application/json", "x-supabase-api-version": "2024-01-01" },
      }));
    expect(answer.data.session).toBeNull();
    expect(isAuthOffline(answer.error)).toBe(false);
    expect(saved).toBeNull();
    expect(events).toContain("SIGNED_OUT");
  });
});
