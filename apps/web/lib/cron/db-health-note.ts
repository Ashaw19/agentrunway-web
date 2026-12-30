/**
 * What the daily database check writes in its heartbeat. The daily routine
 * check copies this note into the alert email, so it is plain words with
 * counts and feature names, never record contents.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { featureLabel } from "@agent-runway/core/lib/ai-activity";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** The feature of each AI call that failed in the last 24 hours (newest 1,000). */
export async function failedAIFeatures(db: SupabaseClient, now: Date = new Date()): Promise<string[]> {
  const { data, error } = await db
    .from("ai_runs")
    .select("feature")
    .eq("outcome", "error")
    .gte("created_at", new Date(now.getTime() - 24 * 3_600_000).toISOString())
    .order("created_at", { ascending: false })
    .limit(1000);
  if (error) {
    console.error("[db-health] failed AI features read failed:", error.code ?? "", error.message);
    return [];
  }
  return (data ?? []).map((r) => r.feature as string);
}

/** "In the last day, 26 AI calls failed (Email reading 26) and 1 AI save failed". */
export function aiFailureText(failedRuns: number, failedWrites: number, features: readonly string[]): string {
  const byFeature = new Map<string, number>();
  for (const f of features) byFeature.set(f, (byFeature.get(f) ?? 0) + 1);
  const named = [...byFeature].sort((a, b) => b[1] - a[1]).map(([f, n]) => `${featureLabel(f)} ${n}`).join(", ");
  const parts = [
    failedRuns > 0 ? `${plural(failedRuns, "AI call")} failed${named ? ` (${named})` : ""}` : "",
    failedWrites > 0 ? `${plural(failedWrites, "AI save")} failed` : "",
  ].filter(Boolean);
  return `In the last day, ${parts.join(" and ")}`;
}

export function healthNote(status: "healthy" | "degraded" | "unhealthy", anomalies: readonly string[]): string {
  return status === "healthy" ? status : `${status}: ${anomalies.join("; ")}`;
}
