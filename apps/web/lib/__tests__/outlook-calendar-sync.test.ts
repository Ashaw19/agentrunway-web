/**
 * Outlook calendar sync (2026-12-30). No run had ever read an event: the
 * delta query rejects $top with a 400. And the upsert named a key that only
 * had a partial unique index, whose error nothing looked at.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";

vi.mock("@/lib/microsoft/token-manager", () => ({
  getValidMicrosoftToken: async () => ({ accessToken: "tok", refreshed: false }),
}));

import { listCalendarWindow } from "@/lib/microsoft/calendar-client";
import { outlookUtcISO, syncOutlookCalendar } from "@/lib/microsoft/calendar-sync";

const NOW = new Date("2026-12-30T06:00:00Z");
const CONN = { id: "conn", access_token_enc: "a", refresh_token_enc: "r", expires_at: "2026-12-30T07:00:00Z" };
const utc = (dateTime: string) => ({ dateTime, timeZone: "UTC" });
const event = (id: string, extra = {}) => ({
  id, subject: `Event ${id}`, start: utc("2027-01-04T14:00:00.0000000"), end: utc("2027-01-04T15:00:00.0000000"), ...extra,
});

type Call = { table: string; op: string; value?: unknown; filters: string[] };

/** Records each statement; answers reads from `known` and `pending`. */
function recorder(opts: { known?: unknown[]; pending?: unknown[]; upsertError?: { code: string; message: string } } = {}) {
  const calls: Call[] = [];
  const db = {
    from(table: string) {
      const call: Call = { table, op: "", filters: [] };
      const q: Record<string, unknown> = {};
      for (const op of ["select", "update", "upsert"]) {
        q[op] = (value: unknown) => { call.op = op; call.value = value; calls.push(call); return q; };
      }
      for (const f of ["eq", "neq", "not", "is", "in", "lt", "gt"]) {
        q[f] = (...a: unknown[]) => { call.filters.push(`${f}:${JSON.stringify(a)}`); return q; };
      }
      q.then = (ok: (v: unknown) => unknown) => {
        const isPending = call.filters.some((f) => f.startsWith("is:"));
        const data = call.op === "select" ? (isPending ? opts.pending : opts.known) ?? [] : null;
        return Promise.resolve({ data, error: call.op === "upsert" ? opts.upsertError ?? null : null }).then(ok);
      };
      return q;
    },
  } as unknown as SupabaseClient;
  return { db, calls };
}

let urls: { url: string; init?: RequestInit }[];
function graph(...pages: unknown[]) {
  urls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    urls.push({ url, init });
    return new Response(JSON.stringify(pages[Math.min(urls.length, pages.length) - 1]), { status: 200 });
  }));
}

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("reading Outlook", () => {
  it("asks calendarView, not its delta query, for times in UTC, and follows pages", async () => {
    graph({ value: [event("1")], "@odata.nextLink": "https://graph.microsoft.com/v1.0/next" }, { value: [event("2")] });
    const events = await listCalendarWindow("tok", { startDateTime: "2026-12-23T06:00:00.000Z", endDateTime: "2027-03-30T06:00:00.000Z" });
    expect(events.map((e) => e.id)).toEqual(["1", "2"]);
    expect(new URL(urls[0].url).pathname).toBe("/v1.0/me/calendarView");
    expect((urls[0].init?.headers as Record<string, string>).Prefer).toBe('outlook.timezone="UTC"');
    expect(urls[1].url).toBe("https://graph.microsoft.com/v1.0/next");
  });

  it("stores a UTC time, a whole day by its date, and refuses another zone", () => {
    expect(outlookUtcISO(utc("2027-01-04T14:00:00.0000000"), false)).toBe("2027-01-04T14:00:00Z");
    expect(outlookUtcISO(utc("2027-01-04T00:00:00.0000000"), true)).toBe("2027-01-04T00:00:00Z");
    expect(() => outlookUtcISO({ dateTime: "2027-01-04T14:00:00", timeZone: "Atlantic Standard Time" }, false)).toThrow(/not UTC/);
  });
});

describe("syncOutlookCalendar", () => {
  it("saves each event once, leaves cancelled ones out, and marks missing ones deleted", async () => {
    graph({ value: [event("1"), event("1"), event("x", { isCancelled: true })] });
    const { db, calls } = recorder({ known: [
      { id: "row-1", source: "outlook", outlook_event_id: "1" },
      { id: "row-gone", source: "outlook", outlook_event_id: "gone" },
    ] });
    expect(await syncOutlookCalendar(db, "u", CONN, NOW)).toEqual({ pulled: 1, pushed: 0, removed: 1, errors: 0 });
    const saved = calls.find((c) => c.op === "upsert")!.value as Record<string, unknown>[];
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ user_id: "u", outlook_event_id: "1", source: "outlook", start_at: "2027-01-04T14:00:00Z" });
    const removed = calls.find((c) => (c.value as { sync_status?: string })?.sync_status === "deleted" && c.op === "update")!;
    expect(removed.filters).toContain('in:["id",["row-gone"]]');
  });

  it("an event made in Agent Runway keeps its source when Outlook returns it", async () => {
    graph({ value: [event("mine")] });
    const { db, calls } = recorder({ known: [{ id: "row", source: "agent_runway", outlook_event_id: "mine" }] });
    await syncOutlookCalendar(db, "u", CONN, NOW);
    expect(calls.some((c) => c.op === "upsert")).toBe(false);
    const update = calls.find((c) => c.table === "calendar_events" && c.op === "update")!;
    expect(update.value).not.toHaveProperty("source");
  });

  it("a save the database refuses fails the run and leaves no sync time", async () => {
    graph({ value: [event("1")] });
    const { db, calls } = recorder({ upsertError: { code: "42P10", message: "no unique constraint" } });
    await expect(syncOutlookCalendar(db, "u", CONN, NOW)).rejects.toThrow(/42P10/);
    expect(calls.some((c) => c.table === "email_connections")).toBe(false);
  });
});

describe("the keys the upserts name", () => {
  it.each(["google", "outlook"])("the newest %s index is unique and not partial", (provider) => {
    const dir = path.resolve(__dirname, "../../supabase/migrations");
    const sql = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()
      .map((f) => readFileSync(path.join(dir, f), "utf8")).join("\n");
    const made = [...sql.matchAll(new RegExp(`CREATE UNIQUE INDEX[^;]*idx_calendar_events_user_${provider}[^;]*;`, "g"))].at(-1)![0];
    expect(made).toContain(`(user_id, ${provider}_event_id)`);
    expect(made).not.toMatch(/WHERE/i);
  });
});
