"use server";

/**
 * People the agent works with (inspectors, lenders, lawyers...) and who is on
 * which deal. These are not clients: they live in their own tables, so they
 * never reach CRM lists, Flight Control, check-ins or client counts.
 *
 * Every action checks the signed-in user and runs on that user's own client,
 * so RLS limits it to their rows. A failure comes back as { ok: false, error },
 * never as a throw.
 */

import { createClient } from "@/lib/supabase/server";
import type { DealRef } from "@agent-runway/core/lib/deal-documents/deal-files";
import type { AgentSide, WorkContact, WorkContactRole } from "@agent-runway/core/types/database";
import { isAgentSide, isRealtorRole, isWorkContactRole, REALTOR_ROLE, workContactSearchFields } from "@/lib/work-contacts";
import { cleanRealtorRow, MAX_IMPORT_ROWS, planRealtorImport, type RealtorRow, type SkippedRealtor } from "@/lib/realtor-import";
import type { ActionResult } from "@/lib/actions/deal-file-actions";

export type WorkContactWithCount = WorkContact & { dealCount: number };

export type WorkContactInput = {
  id?: string;
  name: string;
  role: WorkContactRole;
  company?: string | null;
  email?: string | null;
  phone?: string | null;
  officePhone?: string | null;
  website?: string | null;
  /** A teammate on Andrew's own team or brokerage (realtors). */
  onMyTeam?: boolean;
  notes?: string | null;
  /**
   * Their emails may change a closing date. A new person is trusted unless
   * this is false; an edit changes the answer only when this is given.
   */
  trusted?: boolean;
};

export type WorkContactDeal = {
  partyId: string;
  role: WorkContactRole;
  agentSide: AgentSide | null;
  address: string;
  side: "buyer" | "seller" | "both";
  /** "stage" for a pipeline deal, "status" for a transaction. */
  kind: "stage" | "status";
  state: string;
  ref: DealRef;
};

async function signedInClient() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return user ? { supabase, userId: user.id } : null;
}

const NOT_SIGNED_IN = { ok: false as const, error: "Sign in to continue." };
const FAILED = (what: string) => ({ ok: false as const, error: `Could not ${what}. Try again.` });

const MAX_TEXT = 200;
const MAX_NOTES = 2000;

function clean(value: string | null | undefined, max: number): string | null {
  const v = (value ?? "").trim();
  return v ? v.slice(0, max) : null;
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
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    const name = clean(input?.name, MAX_TEXT);
    if (!name) return { ok: false, error: "Enter a name." };
    if (!isWorkContactRole(input.role)) return { ok: false, error: "Choose a role." };
    const email = clean(input.email, MAX_TEXT)?.toLowerCase() ?? null;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { ok: false, error: "That email address does not look right." };
    }
    const fields = {
      name,
      role: input.role,
      company: clean(input.company, MAX_TEXT),
      email,
      phone: clean(input.phone, 60),
      notes: clean(input.notes, MAX_NOTES),
      // A caller that leaves these out (an older form) keeps what is saved.
      ...(input.officePhone !== undefined || !input.id ? { office_phone: clean(input.officePhone, 60) } : {}),
      ...(input.website !== undefined || !input.id ? { website: clean(input.website, MAX_TEXT) } : {}),
      // Only a realtor is on a team; changing someone's role to another clears it.
      ...(input.onMyTeam !== undefined || !input.id || !isRealtorRole(input.role)
        ? { on_my_team: isRealtorRole(input.role) ? !!input.onMyTeam : false }
        : {}),
    };

    const nowIso = new Date().toISOString();
    let trust: { confirmed_at?: string | null; trust_declined_at?: string | null } = {};
    if (!input.id) {
      trust = input.trusted === false
        ? { confirmed_at: null, trust_declined_at: nowIso }
        : { confirmed_at: nowIso, trust_declined_at: null };
    } else if (typeof input.trusted === "boolean") {
      // Only a changed answer is written, so an untouched box keeps its date.
      const { data: current, error: readError } = await me.supabase
        .from("work_contacts")
        .select("confirmed_at, trust_declined_at")
        .eq("id", input.id)
        .eq("user_id", me.userId)
        .maybeSingle();
      if (readError) return FAILED("save this person");
      const row = current as { confirmed_at: string | null; trust_declined_at: string | null } | null;
      if (row && input.trusted && !row.confirmed_at) trust = { confirmed_at: nowIso, trust_declined_at: null };
      if (row && !input.trusted && (row.confirmed_at || !row.trust_declined_at)) trust = { confirmed_at: null, trust_declined_at: nowIso };
    }

    const res = input.id
      ? await me.supabase
          .from("work_contacts")
          .update({ ...fields, ...trust })
          .eq("id", input.id)
          .eq("user_id", me.userId)
          .select("*")
          .maybeSingle()
      : await me.supabase
          .from("work_contacts")
          .insert({ ...fields, ...trust, user_id: me.userId })
          .select("*")
          .maybeSingle();
    if (res.error?.code === "23505") {
      return { ok: false, error: "You already have someone saved with that email address." };
    }
    if (res.error || !res.data) return FAILED("save this person");
    return { ok: true, contact: res.data as WorkContact };
  } catch {
    return FAILED("save this person");
  }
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
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    if (!isWorkContactRole(role)) return { ok: false, error: "Choose a role." };
    if (agentSide != null && !isAgentSide(agentSide)) return { ok: false, error: "Choose listing agent or buyer's agent." };
    const side = isRealtorRole(role) ? (agentSide ?? null) : null;
    // Both ends must be this user's own rows.
    const [file, person] = await Promise.all([
      me.supabase.from("deal_files").select("id").eq("id", dealFileId).eq("user_id", me.userId).maybeSingle(),
      me.supabase.from("work_contacts").select("id").eq("id", workContactId).eq("user_id", me.userId).maybeSingle(),
    ]);
    if (!file.data || !person.data) return FAILED("add this person to the deal");
    const { data, error } = await me.supabase
      .from("deal_parties")
      .insert({ user_id: me.userId, deal_file_id: dealFileId, work_contact_id: workContactId, role, agent_side: side })
      .select("id")
      .maybeSingle();
    if (error?.code === "23505") return { ok: false, error: "That person is already on this deal in that role." };
    if (error || !data) return FAILED("add this person to the deal");
    return { ok: true, partyId: (data as { id: string }).id };
  } catch {
    return FAILED("add this person to the deal");
  }
}

/** Sets which side a realtor is on for this deal: listing, buyer, or null (not known). */
export async function updateDealPartySide(id: string, agentSide: AgentSide | null): Promise<ActionResult> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    if (agentSide !== null && !isAgentSide(agentSide)) return { ok: false, error: "Choose listing agent or buyer's agent." };
    const { data, error } = await me.supabase
      .from("deal_parties")
      .update({ agent_side: agentSide })
      .eq("id", id)
      .eq("user_id", me.userId)
      .eq("role", REALTOR_ROLE)
      .select("id");
    if (error || !data?.length) return FAILED("change their side on this deal");
    return { ok: true };
  } catch {
    return FAILED("change their side on this deal");
  }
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
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    const { data, error } = await me.supabase
      .from("deal_parties")
      .delete()
      .eq("id", id)
      .eq("user_id", me.userId)
      .select("id");
    if (error || !data?.length) return FAILED("take this person off the deal");
    return { ok: true };
  } catch {
    return FAILED("take this person off the deal");
  }
}

export async function dealsForWorkContact(id: string): Promise<ActionResult<{ deals: WorkContactDeal[] }>> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    const { supabase, userId } = me;

    const parties = await supabase
      .from("deal_parties")
      .select("id, role, agent_side, deal_file:deal_files(id, pipeline_deal_id, transaction_id)")
      .eq("work_contact_id", id)
      .eq("user_id", userId);
    if (parties.error) return FAILED("load this person's deals");

    type Row = {
      id: string;
      role: WorkContactRole;
      agent_side: AgentSide | null;
      deal_file: { id: string; pipeline_deal_id: string | null; transaction_id: string | null } | null;
    };
    const rows = ((parties.data ?? []) as unknown as Row[]).filter((r) => r.deal_file);
    const txIds = rows.map((r) => r.deal_file!.transaction_id).filter((x): x is string => !!x);
    const plIds = rows.map((r) => r.deal_file!.pipeline_deal_id).filter((x): x is string => !!x);

    const [txs, pls] = await Promise.all([
      txIds.length
        ? supabase.from("transactions").select("id, address, side, status").eq("user_id", userId).in("id", txIds)
        : Promise.resolve({ data: [], error: null }),
      plIds.length
        ? supabase.from("pipeline_deals").select("id, address, side, stage").eq("user_id", userId).in("id", plIds)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (txs.error || pls.error) return FAILED("load this person's deals");

    const txById = new Map(((txs.data ?? []) as { id: string; address: string; side: WorkContactDeal["side"]; status: string }[]).map((t) => [t.id, t]));
    const plById = new Map(((pls.data ?? []) as { id: string; address: string; side: WorkContactDeal["side"]; stage: string }[]).map((p) => [p.id, p]));

    const deals: WorkContactDeal[] = [];
    for (const r of rows) {
      const f = r.deal_file!;
      // A closed deal's file points at the transaction: prefer it.
      const tx = f.transaction_id ? txById.get(f.transaction_id) : undefined;
      const pl = f.pipeline_deal_id ? plById.get(f.pipeline_deal_id) : undefined;
      if (tx) {
        deals.push({ partyId: r.id, role: r.role, agentSide: r.agent_side ?? null, address: tx.address, side: tx.side, kind: "status", state: tx.status, ref: { transactionId: tx.id } });
      } else if (pl) {
        deals.push({ partyId: r.id, role: r.role, agentSide: r.agent_side ?? null, address: pl.address, side: pl.side, kind: "stage", state: pl.stage, ref: { pipelineDealId: pl.id } });
      }
    }
    return { ok: true, deals };
  } catch {
    return FAILED("load this person's deals");
  }
}
