/**
 * Couples (client_relationships, type "spouse" or "partner"). Family and friends
 * who are a couple get one quarterly hello between them
 * (core lib/personal-check-ins.ts).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { circleOf } from "@agent-runway/core/lib/people-groups";
import { fetchAllRows } from "@/lib/supabase/fetch-all";

type Pair = { id: string; client_id_a: string; client_id_b: string };

/** Every couple, as pairs of client ids; null when they can't be read. */
export async function loadCouples(supabase: SupabaseClient, userId: string): Promise<[string, string][] | null> {
  const { data, error } = await fetchAllRows<Pair>((from, to) => supabase
    .from("client_relationships")
    .select("id, client_id_a, client_id_b")
    .eq("user_id", userId)
    .in("relationship_type", ["spouse", "partner"])
    .order("id")
    .range(from, to));
  if (error) {
    console.error("[couples] not read:", error.message);
    return null;
  }
  return (data ?? []).map((r) => [r.client_id_a, r.client_id_b]);
}

/** The person's spouse, when the spouse is also family or a friend: the hello asks after them. */
export async function personalSpouse(
  supabase: SupabaseClient,
  userId:   string,
  clientId: string,
): Promise<{ firstName: string; lastContactAt: string | null } | null> {
  const pair = (await loadCouples(supabase, userId))?.find((p) => p.includes(clientId));
  if (!pair) return null;
  const { data } = await supabase
    .from("clients")
    .select("id, name, first_name, personal_circle, last_contact_at")
    .eq("id", pair[0] === clientId ? pair[1] : pair[0])
    .eq("user_id", userId)
    .is("archived_at", null)
    .maybeSingle();
  const spouse = data as { name: string | null; first_name: string | null; personal_circle: string | null; last_contact_at: string | null } | null;
  const firstName = spouse?.first_name?.trim() || spouse?.name?.trim().split(/\s+/)[0];
  return spouse && circleOf(spouse) && firstName ? { firstName, lastContactAt: spouse.last_contact_at } : null;
}
