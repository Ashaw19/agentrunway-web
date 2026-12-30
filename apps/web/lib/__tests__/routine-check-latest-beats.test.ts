/**
 * 2026-12-30: the routine check read the newest 240 beats of all routines at
 * once. The mail check beats 288 times a day, so from 2026-12-12 Finn, Owen,
 * Marcus, Hugo and the weekly digest were reported as "never" while running.
 */
import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { heartbeatReport, ROUTINE_REGISTRY, type HeartbeatRow } from "@agent-runway/core/engines/routine-heartbeats";
import { latestHeartbeats } from "@/lib/cron/heartbeat";
import { aiFailureText, healthNote } from "@/lib/cron/db-health-note";

const NOW = new Date("2026-12-28T11:00:00Z");
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

/** Rows behind the few query steps latestHeartbeats uses, filters applied for real. */
function table(rows: HeartbeatRow[], error: { message: string } | null = null) {
  const query = (list: HeartbeatRow[]) => ({
    select: () => query(list),
    eq: (_c: string, id: string) => query(list.filter((r) => r.routine_id === id)),
    order: () => query([...list].sort((a, b) => b.finished_at.localeCompare(a.finished_at))),
    limit: async (n: number) => ({ data: error ? null : list.slice(0, n), error }),
  });
  return { from: () => query(rows) } as unknown as SupabaseClient;
}

const watched = ROUTINE_REGISTRY.filter((r) => !r.paused);
const mail: HeartbeatRow[] = Array.from({ length: 900 }, (_, i) => ({
  routine_id: "cron:mail-sync", finished_at: ago(i / 12), outcome: "ok", note: null,
}));
const others: HeartbeatRow[] = watched
  .filter((r) => r.id !== "cron:mail-sync")
  .map((r) => ({ routine_id: r.id, finished_at: ago(r.expectedEveryHours * 0.8), outcome: "ok", note: null }));

describe("latestHeartbeats", () => {
  it("a job that beats every five minutes doesn't hide the others", async () => {
    const { beats, error } = await latestHeartbeats(table([...mail, ...others]), watched.map((r) => r.id));
    expect(error).toBeNull();
    expect(beats).toHaveLength(watched.length);
    expect(heartbeatReport(ROUTINE_REGISTRY, beats, NOW).attention).toEqual([]);
  });

  it("a routine that really stopped is still reported", async () => {
    const rows = [...mail, ...others.filter((r) => r.routine_id !== "routine:marcus"),
      { routine_id: "routine:marcus", finished_at: ago(50), outcome: "ok", note: null }];
    const { beats } = await latestHeartbeats(table(rows), watched.map((r) => r.id));
    expect(heartbeatReport(ROUTINE_REGISTRY, beats, NOW).attention.map((s) => [s.id, s.state])).toEqual([["routine:marcus", "overdue"]]);
  });

  it("a failed read is an error, not a list of silent routines", async () => {
    const { beats, error } = await latestHeartbeats(table(mail, { message: "down" }), ["cron:mail-sync"]);
    expect(beats).toEqual([]);
    expect(error?.message).toBe("down");
  });
});

describe("the database check's note", () => {
  it("names the feature and the count", () => {
    const text = aiFailureText(3, 1, ["mail-understanding", "mail-understanding", "chat"]);
    expect(text).toMatch(/^In the last day, 3 AI calls failed \(.+ 2, .+ 1\) and 1 AI save failed$/);
    expect(healthNote("degraded", [text])).toBe(`degraded: ${text}`);
  });
  it("says only healthy when nothing is wrong", () => {
    expect(healthNote("healthy", [])).toBe("healthy");
  });
});
