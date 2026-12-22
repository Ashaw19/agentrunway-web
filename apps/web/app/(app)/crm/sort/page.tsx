import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import { dealClientIds } from "@/lib/crm/people-groups";
import { SortPeopleContent, type SortPerson } from "./sort-people-content";

export const dynamic = "force-dynamic";

/** Sort people as family, friends and clients, a bunch at a time. */
export default async function SortPeoplePage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const [people, settings, withDeals] = await Promise.all([
    fetchAllRows<Omit<SortPerson, "has_deal">>((from, to) => supabase
      .from("clients")
      .select("id, name, status, personal_circle, is_client, last_contact_at")
      .eq("user_id", user.id)
      .is("archived_at", null)
      .order("id")
      .range(from, to)),
    supabase.from("user_settings").select("family_last_names").eq("user_id", user.id).maybeSingle(),
    dealClientIds(supabase, user.id),
  ]);
  if (people.error) console.error("[crm/sort] people not read:", people.error.message);

  return (
    <SortPeopleContent
      initialPeople={(people.data ?? []).map((p) => ({ ...p, has_deal: withDeals.has(p.id) }))}
      initialLastNames={(settings.data?.family_last_names as string[] | null) ?? []}
      loadFailed={Boolean(people.error)}
    />
  );
}
