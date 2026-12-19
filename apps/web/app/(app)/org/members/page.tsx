import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getOrgContext } from "@/lib/org-context";
import { MembersContent } from "./members-content";
import type {
  OrganizationMember,
  OrganizationInvitation,
} from "@/lib/types/organizations";

export default async function MembersPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const orgContext = await getOrgContext();
  if (!orgContext || !orgContext.isAdmin) {
    redirect("/org");
  }

  // Names come from the performance view: user_settings is readable only by
  // its own user and has no foreign key from organization_members, so it
  // can't be embedded here. The view covers active members.
  const [{ data: memberRows }, { data: names }] = await Promise.all([
    supabase
      .from("organization_members")
      .select("*")
      .eq("org_id", orgContext.org.id)
      .neq("status", "departed")
      .order("created_at", { ascending: true })
      .limit(10000),
    supabase
      .from("org_agent_performance")
      .select("user_id, agent_name, avatar_url")
      .eq("org_id", orgContext.org.id)
      .limit(10000),
  ]);
  const nameById = new Map((names ?? []).map((n) => [n.user_id, n]));
  const members = (memberRows ?? []).map((m) => {
    const n = nameById.get(m.user_id);
    return {
      ...m,
      user_settings: n ? { display_name: n.agent_name, avatar_url: n.avatar_url ?? "" } : null,
    };
  });

  // Fetch pending invitations
  const { data: invitations } = await supabase
    .from("organization_invitations")
    .select("*")
    .eq("org_id", orgContext.org.id)
    .is("accepted_at", null)
    .order("created_at", { ascending: false })
    .limit(10000);

  return (
    <MembersContent
      org={orgContext.org}
      isOwner={orgContext.isOwner}
      members={members as (OrganizationMember & {
        user_settings: { display_name: string; avatar_url: string } | null;
      })[]}
      invitations={(invitations ?? []) as OrganizationInvitation[]}
    />
  );
}
