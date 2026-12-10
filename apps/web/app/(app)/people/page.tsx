import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { PeopleContent } from "./people-content";

export const dynamic = "force-dynamic";

export default async function PeoplePage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  return <PeopleContent />;
}
