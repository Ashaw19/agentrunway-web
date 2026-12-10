import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { AssistantContent } from "./assistant-content";

export const dynamic = "force-dynamic";

export default async function AssistantPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  return <AssistantContent />;
}
