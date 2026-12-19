/**
 * People I work with, for Flight Crew and (through the bridge) Duet:
 * realtors, lawyers, lenders, inspectors and the rest. They are not clients:
 * these tools never touch client_records.
 *
 *   searchPeople     read: find saved people, realtors by team or brokerage
 *   savePerson       write: add someone, or change a saved person's details
 *   addPersonToDeal  write: put a saved person on a potential deal or a
 *                    transaction, a realtor as the listing or buyer's agent
 *
 * Writes run on the request's own client, so the write ledger records them
 * and Undo works. Trust (whether someone's emails may change a closing date)
 * is never set here: Andrew answers that on the morning list or the profile.
 */

import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getOrCreateDealFile } from "@agent-runway/core/lib/deal-documents/deal-files";
import type { WorkContact, WorkContactRole } from "@agent-runway/core/types/database";
import {
  REALTOR_ROLE,
  WORK_CONTACT_ROLES,
  dealRoleLabel,
  isRealtorRole,
  workContactRoleLabel,
  workContactSearchFields,
} from "@agent-runway/core/lib/work-contacts";
import { unsureWrite } from "@/lib/ai/tool-failure";

export const PEOPLE_TOOL_NAMES = ["searchPeople", "savePerson", "addPersonToDeal"] as const;

const ROLE_IDS = WORK_CONTACT_ROLES.map((r) => r.id) as [WorkContactRole, ...WorkContactRole[]];
const ROLE_HELP = `Roles: ${WORK_CONTACT_ROLES.map((r) => `${r.id} (${r.label})`).join(", ")}. A realtor is co_op_agent.`;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_RESULTS = 25;

function clean(v: string | null | undefined, max: number): string | null {
  const t = (v ?? "").trim();
  return t ? t.slice(0, max) : null;
}

/** One saved person as a line the model can read back to Andrew. */
export function personLine(c: WorkContact): string {
  const parts = [`${c.name} (${workContactRoleLabel(c.role)}${isRealtorRole(c.role) && c.on_my_team ? ", my team" : ""})`];
  if (c.company) parts.push(c.company);
  if (c.email) parts.push(c.email);
  if (c.phone) parts.push(`${isRealtorRole(c.role) ? "cell" : "phone"} ${c.phone}`);
  if (c.office_phone) parts.push(`office ${c.office_phone}`);
  if (c.website) parts.push(c.website);
  return `${parts.join(" · ")} [id ${c.id}]`;
}

export function createPeopleTools(supabase: SupabaseClient, userId: string): ToolSet {
  return {
    searchPeople: tool({
      description:
        `Find people Andrew works with (People I work with, /people): realtors, lawyers, lenders, inspectors and others. Not clients: use searchClients for clients. Matches name, brokerage or company, email and phones. Returns each person's id for savePerson and addPersonToDeal. ${ROLE_HELP}`,
      inputSchema: z.object({
        query: z.string().max(200).optional().describe("Words to match; leave out to list everyone in the role."),
        role: z.enum(ROLE_IDS).optional(),
        onMyTeam: z.boolean().optional().describe("Realtors only: true for Andrew's teammates, false for agents not on his team."),
      }),
      execute: async ({ query, role, onMyTeam }) => {
        let q = supabase.from("work_contacts").select("*").eq("user_id", userId).order("name", { ascending: true });
        if (role) q = q.eq("role", role);
        if (onMyTeam !== undefined) q = q.eq("role", REALTOR_ROLE).eq("on_my_team", onMyTeam);
        const { data, error } = await q;
        if (error) return "Couldn't load your people right now.";
        const needle = (query ?? "").trim().toLowerCase();
        const found = ((data ?? []) as WorkContact[]).filter(
          (c) => !needle || workContactSearchFields(c).some((f) => (f ?? "").toLowerCase().includes(needle)),
        );
        if (found.length === 0) return needle ? `No one saved matches "${query}".` : "No one saved in that group yet.";
        const lines = found.slice(0, MAX_RESULTS).map(personLine);
        if (found.length > MAX_RESULTS) lines.push(`And ${found.length - MAX_RESULTS} more: narrow the search.`);
        return lines.join("\n");
      },
    }),

    savePerson: tool({
      description:
        `Add someone Andrew works with to People I work with, or change a saved person's details (pass id from searchPeople). Search first so the same person isn't saved twice. For a realtor, company is their brokerage, phone their cell. Fields left out keep what is saved. ${ROLE_HELP}`,
      inputSchema: z.object({
        id: z.string().uuid().optional().describe("A saved person's id, to change them. Leave out to add someone new."),
        name: z.string().min(1).max(200).optional().describe("Required when adding someone."),
        role: z.enum(ROLE_IDS).optional().describe("Required when adding someone."),
        company: z.string().max(200).optional().describe("Brokerage for a realtor; company for anyone else."),
        email: z.string().max(200).optional(),
        phone: z.string().max(60).optional().describe("Cell for a realtor."),
        officePhone: z.string().max(60).optional(),
        website: z.string().max(200).optional(),
        onMyTeam: z.boolean().optional().describe("A realtor on Andrew's own team or brokerage."),
        notes: z.string().max(2000).optional(),
      }),
      needsApproval: true,
      execute: async (a) => {
        const fields: Record<string, unknown> = {};
        if (a.name !== undefined) {
          const name = clean(a.name, 200);
          if (!name) return "A person needs a name.";
          fields.name = name;
        }
        if (a.role !== undefined) fields.role = a.role;
        if (a.company !== undefined) fields.company = clean(a.company, 200);
        if (a.email !== undefined) {
          const email = clean(a.email, 200)?.toLowerCase() ?? null;
          if (email && !EMAIL_RE.test(email)) return "That email address does not look right.";
          fields.email = email;
        }
        if (a.phone !== undefined) fields.phone = clean(a.phone, 60);
        if (a.officePhone !== undefined) fields.office_phone = clean(a.officePhone, 60);
        if (a.website !== undefined) fields.website = clean(a.website, 200);
        if (a.notes !== undefined) fields.notes = clean(a.notes, 2000);

        if (!a.id) {
          if (!fields.name || !a.role) return "To add someone, give their name and role.";
          fields.on_my_team = isRealtorRole(a.role) ? !!a.onMyTeam : false;
          const { data, error } = await supabase
            .from("work_contacts")
            .insert({ ...fields, user_id: userId })
            .select("*")
            .maybeSingle();
          if (error?.code === "23505") return "Someone with that email address is already saved. Use searchPeople to find them.";
          if (error || !data) return unsureWrite("save this person");
          return `Saved to People I work with: ${personLine(data as WorkContact)}`;
        }

        const { data: current, error: readError } = await supabase
          .from("work_contacts")
          .select("role")
          .eq("id", a.id)
          .eq("user_id", userId)
          .maybeSingle();
        if (readError) return "Couldn't change this person. Try again.";
        if (!current) return "That person isn't saved. Use searchPeople to find their id.";
        const role = (a.role ?? (current as { role: WorkContactRole }).role) as WorkContactRole;
        if (a.onMyTeam !== undefined || !isRealtorRole(role)) fields.on_my_team = isRealtorRole(role) ? !!a.onMyTeam : false;
        if (Object.keys(fields).length === 0) return "Nothing to change.";
        const { data, error } = await supabase
          .from("work_contacts")
          .update(fields)
          .eq("id", a.id)
          .eq("user_id", userId)
          .select("*")
          .maybeSingle();
        if (error?.code === "23505") return "Someone else saved has that email address.";
        if (error || !data) return "Couldn't change this person. Try again.";
        return `Updated: ${personLine(data as WorkContact)}`;
      },
    }),

    addPersonToDeal: tool({
      description:
        "Put a saved person on a deal's People on this deal (its documents panel): a potential deal (pipelineDealId, from searchPipelineDeals) or a transaction (transactionId, from searchTransactions). Find the person's id with searchPeople, or save them with savePerson first. For a realtor give agentSide: 'listing' (the listing agent) or 'buyer' (the buyer's agent). role defaults to the person's usual role.",
      inputSchema: z.object({
        personId: z.string().uuid(),
        pipelineDealId: z.string().uuid().optional(),
        transactionId: z.string().uuid().optional(),
        role: z.enum(ROLE_IDS).optional(),
        agentSide: z.enum(["listing", "buyer"]).optional(),
      }),
      needsApproval: true,
      execute: async ({ personId, pipelineDealId, transactionId, role, agentSide }) => {
        if (!pipelineDealId === !transactionId) return "Give exactly one of pipelineDealId or transactionId.";
        const { data: person, error: personError } = await supabase
          .from("work_contacts")
          .select("id, name, role")
          .eq("id", personId)
          .eq("user_id", userId)
          .maybeSingle();
        if (personError) return "Couldn't add this person to the deal. Try again.";
        if (!person) return "That person isn't saved. Use searchPeople to find their id.";
        const p = person as { id: string; name: string; role: WorkContactRole };
        const dealRole = role ?? p.role;
        const side = isRealtorRole(dealRole) ? (agentSide ?? null) : null;
        let fileId: string;
        try {
          const file = await getOrCreateDealFile(
            supabase,
            userId,
            pipelineDealId ? { pipelineDealId } : { transactionId: transactionId! },
          );
          fileId = file.id;
        } catch {
          return "Couldn't find that deal. Check the id with searchPipelineDeals or searchTransactions.";
        }
        const { error } = await supabase
          .from("deal_parties")
          .insert({ user_id: userId, deal_file_id: fileId, work_contact_id: p.id, role: dealRole, agent_side: side });
        if (error?.code === "23505") return `${p.name} is already on this deal in that role.`;
        if (error) return "Couldn't add this person to the deal. Try again.";
        return `Added ${p.name} to the deal as ${dealRoleLabel(dealRole, side)}.`;
      },
    }),
  };
}
