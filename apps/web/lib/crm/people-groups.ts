/**
 * The database side of family, friends and clients (core
 * lib/people-groups.ts, migration 00222): who has a deal, and clearing
 * waiting messages that no longer suit a person once they are sorted.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { cleanLastNames, hasFamilyLastName, outreachFits, type PersonalCircle, type PersonLabels } from "@agent-runway/core/lib/people-groups";
import { fetchAllRows } from "@/lib/supabase/fetch-all";

/**
 * Everyone with a deal on record (their own or as co-buyer) or a potential
 * deal that isn't lost. A read that fails is logged and leaves its people
 * out: they lose a welcome email this time, never the other way round.
 */
export async function dealClientIds(supabase: SupabaseClient, userId: string): Promise<Set<string>> {
  const [records, coParties, pipeline, listings] = await Promise.all([
    fetchAllRows<{ id: string; client_id: string | null; condition_status: string | null }>((from, to) => supabase
      .from("client_records").select("id, client_id, condition_status")
      .eq("user_id", userId).not("client_id", "is", null).order("id").range(from, to)),
    fetchAllRows<{ id: string; co_client_id: string | null }>((from, to) => supabase
      .from("client_record_co_parties").select("id, co_client_id")
      .eq("user_id", userId).order("id").range(from, to)),
    fetchAllRows<{ id: string; client_id: string | null; stage: string | null }>((from, to) => supabase
      .from("pipeline_deals").select("id, client_id, stage")
      .eq("user_id", userId).not("client_id", "is", null).order("id").range(from, to)),
    fetchAllRows<{ id: string; client_id: string | null; status: string | null }>((from, to) => supabase
      .from("listing_appointments").select("id, client_id, status")
      .eq("user_id", userId).not("client_id", "is", null).order("id").range(from, to)),
  ]);
  for (const [what, res] of Object.entries({ records, coParties, pipeline, listings })) {
    if (res.error) console.error(`[people-groups] ${what} not read: ${res.error.message}`);
  }
  const ids = new Set<string>();
  const add = (id: string | null) => { if (id) ids.add(id); };
  for (const r of records.data ?? []) if (r.condition_status !== "collapsed") add(r.client_id);
  for (const r of coParties.data ?? []) add(r.co_client_id);
  for (const r of pipeline.data ?? []) if (r.stage !== "lost") add(r.client_id);
  for (const r of listings.data ?? []) if (r.status !== "lost") add(r.client_id);
  return ids;
}

interface WaitingRow {
  id:               string;
  client_id:        string;
  opportunity_type: string;
  context:          Record<string, unknown> | null;
  clients:          PersonLabels | null;
}

/**
 * Skips the waiting emails Flight Control wrote on its own that no longer
 * suit the person: a "glad we connected" for someone now sorted as a friend.
 * One the agent asked for (no outreach_score) or edited stays. `clientIds`
 * limits it to the people just sorted. Returns how many were cleared.
 */
export async function clearOutreachThatDoesntFit(
  supabase:  SupabaseClient,
  userId:    string,
  hasDeal:   ReadonlySet<string>,
  clientIds?: ReadonlySet<string>,
): Promise<number> {
  const { data, error } = await fetchAllRows<WaitingRow>((from, to) => supabase
    .from("outreach_queue")
    .select("id, client_id, opportunity_type, context, clients(personal_circle, is_client, status)")
    .eq("user_id", userId)
    .in("status", ["draft", "ready"])
    .is("final_body", null)
    .order("id")
    .range(from, to) as unknown as PromiseLike<{ data: WaitingRow[] | null; error: { message: string } | null }>);
  if (error) {
    console.error("[people-groups] waiting messages not read:", error.message);
    return 0;
  }
  const ids = (data ?? [])
    .filter((r) => r.clients
      && (!clientIds || clientIds.has(r.client_id))
      && r.context?.outreach_score != null
      && !outreachFits(r.opportunity_type, r.clients, hasDeal.has(r.client_id)))
    .map((r) => r.id);
  if (ids.length === 0) return 0;
  const { error: skipError } = await supabase
    .from("outreach_queue")
    .update({ status: "skipped" })
    .eq("user_id", userId)
    .in("id", ids)
    .in("status", ["draft", "ready"]);
  if (skipError) {
    console.error("[people-groups] waiting messages not cleared:", skipError.message);
    return 0;
  }
  return ids.length;
}

// ── Sorting ──────────────────────────────────────────────────────────────────

/** Only the labels named change: setting family never touches client, and the reverse. */
export interface LabelPatch {
  personal_circle?: PersonalCircle | null;
  is_client?:       boolean;
}

/** Most people one sort may cover (the sorting screen's "Select all"). */
export const MAX_PEOPLE_PER_SORT = 1000;

/**
 * Labels these people and clears waiting messages that no longer suit them.
 * Returns the ids saved, which leaves out any that aren't the user's.
 */
export async function labelPeople(
  supabase: SupabaseClient,
  userId:   string,
  ids:      readonly string[],
  patch:    LabelPatch,
): Promise<{ ok: true; ids: string[] } | { ok: false; message: string }> {
  const saved: string[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase
      .from("clients")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq("user_id", userId)
      .in("id", ids.slice(i, i + 100))
      .select("id");
    if (error) {
      console.error("[people-groups] labels not saved:", error.message);
      return { ok: false, message: saved.length > 0 ? `Only ${saved.length} of ${ids.length} were saved. Try the rest again.` : "Not saved. Try again." };
    }
    saved.push(...((data ?? []) as { id: string }[]).map((r) => r.id));
  }
  if (saved.length > 0) await clearOutreachThatDoesntFit(supabase, userId, await dealClientIds(supabase, userId), new Set(saved));
  return { ok: true, ids: saved };
}

/**
 * Saves the family last names and labels everyone who has one and no circle
 * yet. Someone already family or a friend keeps what the agent chose.
 */
export async function saveFamilyLastNames(
  supabase: SupabaseClient,
  userId:   string,
  raw:      readonly string[],
): Promise<{ ok: true; names: string[]; ids: string[] } | { ok: false; message: string }> {
  const names = cleanLastNames(raw).slice(0, 50);
  const { error } = await supabase.from("user_settings").update({ family_last_names: names }).eq("user_id", userId);
  if (error) {
    console.error("[people-groups] family last names not saved:", error.message);
    return { ok: false, message: "Not saved. Try again." };
  }
  const { data, error: readError } = await fetchAllRows<{ id: string; name: string; last_name: string | null }>((from, to) => supabase
    .from("clients")
    .select("id, name, last_name")
    .eq("user_id", userId)
    .is("personal_circle", null)
    .is("archived_at", null)
    .order("id")
    .range(from, to));
  if (readError) return { ok: false, message: "The names are saved, but the people who have them weren't labelled. Try again." };
  const ids = (data ?? []).filter((c) => hasFamilyLastName(c, names)).map((c) => c.id);
  if (ids.length === 0) return { ok: true, names, ids: [] };
  const labelled = await labelPeople(supabase, userId, ids, { personal_circle: "family" });
  return labelled.ok ? { ok: true, names, ids: labelled.ids } : labelled;
}
