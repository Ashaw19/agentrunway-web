/**
 * Saving the people the agent works with (realtors, lawyers, lenders...) and
 * who is on which deal. One set of writers for web (lib/actions/
 * work-contact-actions.ts) and the phone (apps/mobile/stores/people-store.ts),
 * so both clean, check and link people the same way. Each takes the signed-in
 * user's own client, so RLS applies, and never throws: a failure comes back as
 * { ok: false, error } with an error code the caller words.
 *
 * Not here: the list import and deleting a person (web only).
 *
 * Deno-safe: relative imports only.
 */

import type { DbClient } from "./db-client";
import { getOrCreateDealFile, findDealFile, type DealRef } from "./deal-documents/deal-files";
import { isAgentSide, isRealtorRole, isWorkContactRole, REALTOR_ROLE } from "./work-contacts";
import type { AgentSide, DealParty, WorkContact, WorkContactRole } from "../types/database";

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

export type WorkContactError =
  | "name"
  | "role"
  | "email"
  | "side"
  | "duplicate_email"
  | "already_on_deal"
  | "not_found"
  | "failed";

/** The words web shows (English). The phone has its own, in en and fr-CA. */
export const WORK_CONTACT_ERROR_TEXT: Record<WorkContactError, string> = {
  name: "Enter a name.",
  role: "Choose a role.",
  email: "That email address does not look right.",
  side: "Choose listing agent or buyer's agent.",
  duplicate_email: "You already have someone saved with that email address.",
  already_on_deal: "That person is already on this deal in that role.",
  not_found: "That person or deal was not found.",
  failed: "That did not save. Try again.",
};

export type WriteResult<T = object> = ({ ok: true } & T) | { ok: false; error: WorkContactError };

const MAX_TEXT = 200;
const MAX_NOTES = 2000;
const DUPLICATE = "23505";

function clean(value: string | null | undefined, max: number): string | null {
  const v = (value ?? "").trim();
  return v ? v.slice(0, max) : null;
}

/**
 * The columns a save writes, cleaned and checked. On an edit, a field the
 * caller leaves out (undefined) keeps its saved value; only a realtor is on a
 * team, so another role always clears it.
 */
export function workContactFields(
  input: WorkContactInput,
): { ok: true; fields: Record<string, unknown> } | { ok: false; error: WorkContactError } {
  const name = clean(input?.name, MAX_TEXT);
  if (!name) return { ok: false, error: "name" };
  if (!isWorkContactRole(input.role)) return { ok: false, error: "role" };
  const email = clean(input.email, MAX_TEXT)?.toLowerCase() ?? null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "email" };
  const isEdit = !!input.id;
  return {
    ok: true,
    fields: {
      name,
      role: input.role,
      company: clean(input.company, MAX_TEXT),
      email,
      phone: clean(input.phone, 60),
      notes: clean(input.notes, MAX_NOTES),
      ...(input.officePhone !== undefined || !isEdit ? { office_phone: clean(input.officePhone, 60) } : {}),
      ...(input.website !== undefined || !isEdit ? { website: clean(input.website, MAX_TEXT) } : {}),
      ...(input.onMyTeam !== undefined || !isEdit || !isRealtorRole(input.role)
        ? { on_my_team: isRealtorRole(input.role) ? !!input.onMyTeam : false }
        : {}),
    },
  };
}

/** Creates or updates a person. */
export async function saveWorkContact(
  db: DbClient,
  userId: string,
  input: WorkContactInput,
): Promise<WriteResult<{ contact: WorkContact }>> {
  try {
    const checked = workContactFields(input);
    if (!checked.ok) return checked;
    const { fields } = checked;

    const nowIso = new Date().toISOString();
    let trust: { confirmed_at?: string | null; trust_declined_at?: string | null } = {};
    if (!input.id) {
      trust = input.trusted === false
        ? { confirmed_at: null, trust_declined_at: nowIso }
        : { confirmed_at: nowIso, trust_declined_at: null };
    } else if (typeof input.trusted === "boolean") {
      // Only a changed answer is written, so an untouched box keeps its date.
      const { data: current, error: readError } = await db
        .from("work_contacts")
        .select("confirmed_at, trust_declined_at")
        .eq("id", input.id)
        .eq("user_id", userId)
        .maybeSingle();
      if (readError) return { ok: false, error: "failed" };
      const row = current as { confirmed_at: string | null; trust_declined_at: string | null } | null;
      if (row && input.trusted && !row.confirmed_at) trust = { confirmed_at: nowIso, trust_declined_at: null };
      if (row && !input.trusted && (row.confirmed_at || !row.trust_declined_at)) trust = { confirmed_at: null, trust_declined_at: nowIso };
    }

    const res = input.id
      ? await db
          .from("work_contacts")
          .update({ ...fields, ...trust })
          .eq("id", input.id)
          .eq("user_id", userId)
          .select("*")
          .maybeSingle()
      : await db
          .from("work_contacts")
          .insert({ ...fields, ...trust, user_id: userId })
          .select("*")
          .maybeSingle();
    if (res.error?.code === DUPLICATE) return { ok: false, error: "duplicate_email" };
    if (res.error || !res.data) return { ok: false, error: "failed" };
    return { ok: true, contact: res.data as WorkContact };
  } catch {
    return { ok: false, error: "failed" };
  }
}

/** Puts a saved person on a deal file. A side is kept only for a realtor. */
export async function addDealParty(
  db: DbClient,
  userId: string,
  dealFileId: string,
  workContactId: string,
  role: WorkContactRole,
  agentSide?: AgentSide | null,
): Promise<WriteResult<{ partyId: string }>> {
  try {
    if (!isWorkContactRole(role)) return { ok: false, error: "role" };
    if (agentSide != null && !isAgentSide(agentSide)) return { ok: false, error: "side" };
    const side = isRealtorRole(role) ? (agentSide ?? null) : null;
    // Both ends must be this user's own rows.
    const [file, person] = await Promise.all([
      db.from("deal_files").select("id").eq("id", dealFileId).eq("user_id", userId).maybeSingle(),
      db.from("work_contacts").select("id").eq("id", workContactId).eq("user_id", userId).maybeSingle(),
    ]);
    if (!file.data || !person.data) return { ok: false, error: "not_found" };
    const { data, error } = await db
      .from("deal_parties")
      .insert({ user_id: userId, deal_file_id: dealFileId, work_contact_id: workContactId, role, agent_side: side })
      .select("id")
      .maybeSingle();
    if (error?.code === DUPLICATE) return { ok: false, error: "already_on_deal" };
    if (error || !data) return { ok: false, error: "failed" };
    return { ok: true, partyId: (data as { id: string }).id };
  } catch {
    return { ok: false, error: "failed" };
  }
}

/** Puts a saved person on a pipeline deal or transaction, making its file on first use. */
export async function addPersonToDeal(
  db: DbClient,
  userId: string,
  ref: DealRef,
  workContactId: string,
  role: WorkContactRole,
  agentSide?: AgentSide | null,
): Promise<WriteResult<{ partyId: string; dealFileId: string }>> {
  try {
    const file = await getOrCreateDealFile(db, userId, ref);
    const res = await addDealParty(db, userId, file.id, workContactId, role, agentSide);
    return res.ok ? { ok: true, partyId: res.partyId, dealFileId: file.id } : res;
  } catch {
    return { ok: false, error: "failed" };
  }
}

/** Sets which side a realtor is on for one deal: listing, buyer, or null (not known). */
export async function updateDealPartySide(
  db: DbClient,
  userId: string,
  partyId: string,
  agentSide: AgentSide | null,
): Promise<WriteResult> {
  try {
    if (agentSide !== null && !isAgentSide(agentSide)) return { ok: false, error: "side" };
    const { data, error } = await db
      .from("deal_parties")
      .update({ agent_side: agentSide })
      .eq("id", partyId)
      .eq("user_id", userId)
      .eq("role", REALTOR_ROLE)
      .select("id");
    if (error || !data?.length) return { ok: false, error: "failed" };
    return { ok: true };
  } catch {
    return { ok: false, error: "failed" };
  }
}

/** Takes the person off this deal. The person stays saved. */
export async function removeDealParty(db: DbClient, userId: string, partyId: string): Promise<WriteResult> {
  try {
    const { data, error } = await db
      .from("deal_parties")
      .delete()
      .eq("id", partyId)
      .eq("user_id", userId)
      .select("id");
    if (error || !data?.length) return { ok: false, error: "failed" };
    return { ok: true };
  } catch {
    return { ok: false, error: "failed" };
  }
}

export type DealPartyWithPerson = DealParty & { work_contact: WorkContact | null };

/** Who is on a deal. A deal with no file yet has nobody; this never makes a file. */
export async function peopleOnDeal(
  db: DbClient,
  userId: string,
  ref: DealRef,
): Promise<WriteResult<{ parties: DealPartyWithPerson[] }>> {
  try {
    const file = await findDealFile(db, userId, ref);
    if (!file) return { ok: true, parties: [] };
    const { data, error } = await db
      .from("deal_parties")
      .select("*, work_contact:work_contacts(*)")
      .eq("deal_file_id", file.id)
      .eq("user_id", userId);
    if (error) return { ok: false, error: "failed" };
    const parties = ((data ?? []) as DealPartyWithPerson[]).sort((a, b) =>
      (a.work_contact?.name ?? "").localeCompare(b.work_contact?.name ?? ""),
    );
    return { ok: true, parties };
  } catch {
    return { ok: false, error: "failed" };
  }
}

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

/** The deals one person is on, with their role and side on each. */
export async function dealsForWorkContact(
  db: DbClient,
  userId: string,
  workContactId: string,
): Promise<WriteResult<{ deals: WorkContactDeal[] }>> {
  try {
    const parties = await db
      .from("deal_parties")
      .select("id, role, agent_side, deal_file:deal_files(id, pipeline_deal_id, transaction_id)")
      .eq("work_contact_id", workContactId)
      .eq("user_id", userId);
    if (parties.error) return { ok: false, error: "failed" };

    type Row = {
      id: string;
      role: WorkContactRole;
      agent_side: AgentSide | null;
      deal_file: { id: string; pipeline_deal_id: string | null; transaction_id: string | null } | null;
    };
    const rows = ((parties.data ?? []) as Row[]).filter((r) => r.deal_file);
    const txIds = rows.map((r) => r.deal_file!.transaction_id).filter((x): x is string => !!x);
    const plIds = rows.map((r) => r.deal_file!.pipeline_deal_id).filter((x): x is string => !!x);

    const [txs, pls] = await Promise.all([
      txIds.length
        ? db.from("transactions").select("id, address, side, status").eq("user_id", userId).in("id", txIds)
        : Promise.resolve({ data: [], error: null }),
      plIds.length
        ? db.from("pipeline_deals").select("id, address, side, stage").eq("user_id", userId).in("id", plIds)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (txs.error || pls.error) return { ok: false, error: "failed" };

    type Tx = { id: string; address: string; side: WorkContactDeal["side"]; status: string };
    type Pl = { id: string; address: string; side: WorkContactDeal["side"]; stage: string };
    const txById = new Map(((txs.data ?? []) as Tx[]).map((t) => [t.id, t]));
    const plById = new Map(((pls.data ?? []) as Pl[]).map((p) => [p.id, p]));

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
    return { ok: false, error: "failed" };
  }
}
