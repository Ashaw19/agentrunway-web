"use server";

/**
 * People the agent works with (inspectors, lenders, lawyers...) and who is on
 * which deal. These are not clients: they live in their own tables, so they
 * never reach CRM lists, Flight Control, check-ins or client counts.
 *
 * Saving and linking people runs through core's writers
 * (core/lib/work-contact-writers.ts), the same ones the phone uses. Every
 * action checks the signed-in user and runs on that user's own client, so RLS
 * limits it to their rows. A failure comes back as { ok: false, error },
 * never as a throw.
 */

import { createClient } from "@/lib/supabase/server";
import type { AgentSide, WorkContact, WorkContactRole } from "@agent-runway/core/types/database";
import { isWorkContactRole, REALTOR_ROLE, workContactSearchFields } from "@agent-runway/core/lib/work-contacts";
import * as writers from "@agent-runway/core/lib/work-contact-writers";
import {
  WORK_CONTACT_ERROR_TEXT,
  type WorkContactDeal,
  type WorkContactError,
  type WorkContactInput,
} from "@agent-runway/core/lib/work-contact-writers";
import { cleanRealtorRow, MAX_IMPORT_ROWS, planRealtorImport, type RealtorRow, type SkippedRealtor } from "@/lib/realtor-import";
import type { ActionResult } from "@/lib/actions/deal-file-actions";

export type { WorkContactDeal, WorkContactInput };
export type WorkContactWithCount = WorkContact & { dealCount: number };

async function signedInClient() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return user ? { supabase, userId: user.id } : null;
}

const NOT_SIGNED_IN = { ok: false as const, error: "Sign in to continue." };
const FAILED = (what: string) => ({ ok: false as const, error: `Could not ${what}. Try again.` });

/** A writer's error code in words; a plain failure names what could not be done. */
function errorText(code: WorkContactError, what: string): { ok: false; error: string } {
  return code === "failed" || code === "not_found" ? FAILED(what) : { ok: false, error: WORK_CONTACT_ERROR_TEXT[code] };
}

export async function listWorkContacts(
  query?: string,
  role?: WorkContactRole,
): Promise<ActionResult<{ contacts: WorkContactWithCount[] }>> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    const { supabase, userId } = me;

    let q = supabase.from("work_contacts").select("*").eq("user_id", userId).order("name", { ascending: true });
    if (role) {
      if (!isWorkContactRole(role)) return { ok: false, error: "That is not a role." };
      q = q.eq("role", role);
    }
    const [people, parties] = await Promise.all([
      q,
      supabase.from("deal_parties").select("work_contact_id, deal_file_id").eq("user_id", userId),
    ]);
    if (people.error || parties.error) return FAILED("load your people");

    const dealsByPerson = new Map<string, Set<string>>();
    for (const p of (parties.data ?? []) as { work_contact_id: string; deal_file_id: string }[]) {
      const set = dealsByPerson.get(p.work_contact_id) ?? new Set<string>();
      set.add(p.deal_file_id);
      dealsByPerson.set(p.work_contact_id, set);
    }

    const needle = (query ?? "").trim().toLowerCase();
    const contacts = ((people.data ?? []) as WorkContact[])
      .filter((c) =>
        !needle ||
        workContactSearchFields(c).some((f) => (f ?? "").toLowerCase().includes(needle)),
      )
      .map((c) => ({ ...c, dealCount: dealsByPerson.get(c.id)?.size ?? 0 }));
    return { ok: true, contacts };
  } catch {
    return FAILED("load your people");
  }
}

export async function saveWorkContact(input: WorkContactInput): Promise<ActionResult<{ contact: WorkContact }>> {
  const me = await signedInClient().catch(() => null);
  if (!me) return NOT_SIGNED_IN;
  const res = await writers.saveWorkContact(me.supabase, me.userId, input);
  return res.ok ? { ok: true, contact: res.contact } : errorText(res.error, "save this person");
}

/** Removes the person and their links to deals. Documents and deals are untouched. */
export async function deleteWorkContact(id: string): Promise<ActionResult> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    const { data, error } = await me.supabase
      .from("work_contacts")
      .delete()
      .eq("id", id)
      .eq("user_id", me.userId)
      .select("id");
    if (error || !data?.length) return FAILED("remove this person");
    return { ok: true };
  } catch {
    return FAILED("remove this person");
  }
}

export async function addDealParty(
  dealFileId: string,
  workContactId: string,
  role: WorkContactRole,
  agentSide?: AgentSide | null,
): Promise<ActionResult<{ partyId: string }>> {
  const me = await signedInClient().catch(() => null);
  if (!me) return NOT_SIGNED_IN;
  const res = await writers.addDealParty(me.supabase, me.userId, dealFileId, workContactId, role, agentSide);
  return res.ok ? { ok: true, partyId: res.partyId } : errorText(res.error, "add this person to the deal");
}

/** Sets which side a realtor is on for this deal: listing, buyer, or null (not known). */
export async function updateDealPartySide(id: string, agentSide: AgentSide | null): Promise<ActionResult> {
  const me = await signedInClient().catch(() => null);
  if (!me) return NOT_SIGNED_IN;
  const res = await writers.updateDealPartySide(me.supabase, me.userId, id, agentSide);
  return res.ok ? { ok: true } : errorText(res.error, "change their side on this deal");
}

export type RealtorImportResult = { added: number; skipped: SkippedRealtor[] };

/**
 * Saves a list of realtors from the People page's import. Each row is checked
 * again here; anyone already saved (same email or same name) is skipped and
 * never changed. Imported people are not asked about on the morning list:
 * their emailed closing-date changes stay notes unless `trusted` is true.
 */
export async function importRealtors(
  rows: (Partial<RealtorRow> & { line?: number })[],
  options: { onMyTeam?: boolean; trusted?: boolean } = {},
): Promise<ActionResult<RealtorImportResult>> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    if (!Array.isArray(rows) || rows.length === 0) return { ok: false, error: "There is no one in that list." };
    if (rows.length > MAX_IMPORT_ROWS) return { ok: false, error: `Add up to ${MAX_IMPORT_ROWS} people at a time.` };

    const clean: (RealtorRow & { line: number })[] = [];
    const skipped: SkippedRealtor[] = [];
    rows.forEach((r, i) => {
      const line = typeof r?.line === "number" ? r.line : i + 1;
      const out = cleanRealtorRow(r ?? {});
      if (!out) skipped.push({ line, name: "", reason: "No name" });
      else clean.push({ ...out.row, line });
    });

    const { data: existing, error: readError } = await me.supabase
      .from("work_contacts")
      .select("name, email")
      .eq("user_id", me.userId);
    if (readError) return FAILED("add these people");
    const plan = planRealtorImport(clean, (existing ?? []) as { name: string; email: string | null }[]);
    skipped.push(...plan.skipped);

    const nowIso = new Date().toISOString();
    const trust: { confirmed_at: string | null; trust_declined_at: string | null } = options.trusted
      ? { confirmed_at: nowIso, trust_declined_at: null }
      : { confirmed_at: null, trust_declined_at: nowIso };
    const toRow = (r: RealtorRow) => ({
      user_id: me.userId,
      role: REALTOR_ROLE,
      name: r.name,
      company: r.brokerage,
      email: r.email,
      phone: r.cell,
      office_phone: r.officePhone,
      website: r.website,
      on_my_team: !!options.onMyTeam,
      ...trust,
    });

    let added = 0;
    const CHUNK = 200;
    for (let i = 0; i < plan.add.length; i += CHUNK) {
      const chunk = plan.add.slice(i, i + CHUNK);
      const { data, error } = await me.supabase.from("work_contacts").insert(chunk.map(toRow)).select("id");
      if (!error) {
        added += data?.length ?? 0;
        continue;
      }
      // One row clashed (someone saved the same email meanwhile): save the rest one by one.
      for (const r of chunk) {
        const one = await me.supabase.from("work_contacts").insert(toRow(r)).select("id");
        if (!one.error) added += 1;
        else skipped.push({ line: r.line, name: r.name, reason: one.error.code === "23505" ? "Already saved" : "Could not save" });
      }
    }
    skipped.sort((a, b) => a.line - b.line);
    return { ok: true, added, skipped };
  } catch {
    return FAILED("add these people");
  }
}

/** Takes the person off this deal. The person stays in your list. */
export async function removeDealParty(id: string): Promise<ActionResult> {
  const me = await signedInClient().catch(() => null);
  if (!me) return NOT_SIGNED_IN;
  const res = await writers.removeDealParty(me.supabase, me.userId, id);
  return res.ok ? { ok: true } : errorText(res.error, "take this person off the deal");
}

export async function dealsForWorkContact(id: string): Promise<ActionResult<{ deals: WorkContactDeal[] }>> {
  const me = await signedInClient().catch(() => null);
  if (!me) return NOT_SIGNED_IN;
  const res = await writers.dealsForWorkContact(me.supabase, me.userId, id);
  return res.ok ? { ok: true, deals: res.deals } : errorText(res.error, "load this person's deals");
}
