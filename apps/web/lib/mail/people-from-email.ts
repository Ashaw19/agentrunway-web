/**
 * People I work with, from one email on a deal. Finds (or creates) the person
 * the email is from and links them to the deal. Never Andrew, never a client.
 * A person already on the deal file, under any role, is not linked again.
 * Every insert and update is recorded in the AI activity ledger. Never throws
 * on a unique conflict: that means the row already exists.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { WorkContact, WorkContactRole } from "@agent-runway/core/types/database";
import { recordAssistantWrites, type AssistantWrite } from "./assistant-writes";
import type { MailUnderstanding } from "./understanding";
import { isNoticeOnlySender } from "./notice-senders";
import { isSystemAddress } from "./triage";

const ROLE_MAP: Partial<Record<MailUnderstanding["senderRole"], WorkContactRole>> = {
  co_op_agent: "co_op_agent",
  lawyer: "lawyer",
  lender: "lender",
  mortgage_broker: "mortgage_broker",
  brokerage_admin: "brokerage_admin",
  inspector: "inspector",
  appraiser: "appraiser",
  contractor: "contractor",
};

/** Whole rows: the ledger's images must be the full row, or undo sees a change that never happened. */
type StoredContact = WorkContact;
const CONTACT_COLS = "*";

const clean = (v: string | null | undefined): string | null => {
  const t = v?.trim();
  return t ? t : null;
};
const blank = (v: string | null | undefined) => !v || !v.trim();
const isConflict = (e: { code?: string } | null) => e?.code === "23505";

async function loadContacts(admin: SupabaseClient, userId: string): Promise<StoredContact[] | null> {
  try {
    const { data, error } = await admin.from("work_contacts").select(CONTACT_COLS).eq("user_id", userId);
    if (error) {
      console.warn("[people-from-email] work_contacts load failed:", error.code ?? "");
      return null;
    }
    return (data as StoredContact[] | null) ?? [];
  } catch (err) {
    console.warn("[people-from-email] work_contacts load threw:", err instanceof Error ? err.name : "unknown");
    return null;
  }
}

/** True when the contact is on the deal file under any role. A failed read counts as linked. */
async function alreadyOnDealFile(
  admin: SupabaseClient,
  userId: string,
  dealFileId: string,
  workContactId: string,
): Promise<boolean> {
  const { data, error } = await admin
    .from("deal_parties")
    .select("id")
    .eq("user_id", userId)
    .eq("deal_file_id", dealFileId)
    .eq("work_contact_id", workContactId)
    .limit(1);
  if (error) {
    console.warn("[people-from-email] deal_parties lookup failed:", error.code ?? "");
    return true;
  }
  return (data ?? []).length > 0;
}

const normName = (n: string) => n.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Email match wins. With an email on the candidate, a name match counts only
 * when the stored contact has no email (otherwise it is a different person).
 * With no candidate email, a name match counts.
 */
function findPerson(contacts: StoredContact[], email: string | null, name: string): StoredContact | null {
  const e = email?.trim().toLowerCase();
  if (e) {
    const byEmail = contacts.find((c) => c.email?.trim().toLowerCase() === e);
    if (byEmail) return byEmail;
  }
  const n = normName(name);
  if (!n) return null;
  return contacts.find((c) => normName(c.name) === n && (!e || blank(c.email))) ?? null;
}

export async function linkPeopleFromEmail(
  deps: { admin: SupabaseClient },
  input: {
    userId: string;
    dealFileId: string;
    ownAddresses: string[];
    understanding: MailUnderstanding;
    message: { from_address: string | null; from_name: string | null; graph_id: string };
  },
): Promise<{ created: number; linked: number }> {
  const { admin } = deps;
  const { userId, dealFileId, understanding, message } = input;
  const counts = { created: 0, linked: 0 };
  const writes: AssistantWrite[] = [];

  try {
    const role = ROLE_MAP[understanding.senderRole];
    if (!role) return counts;
    if (understanding.contact.matchedClientId) return counts;

    const own = new Set(input.ownAddresses.map((a) => a.trim().toLowerCase()));
    const senderEmail = clean(message.from_address);
    const senderName = clean(message.from_name);

    let contacts = await loadContacts(admin, userId);
    if (!contacts) return counts;
    const matchedId = understanding.contact.matchedWorkContactId;
    const matched = matchedId ? contacts.find((c) => c.id === matchedId) ?? null : null;

    // A notice-only service (Touchbase) is never a person: not its address,
    // and not its own name given back as a new person.
    const noticeSender = isNoticeOnlySender(senderEmail);
    const np = understanding.contact.newPerson;
    const npNameRaw = clean(np?.name);
    const npName = noticeSender && npNameRaw && senderName && npNameRaw.toLowerCase() === senderName.toLowerCase() ? null : npNameRaw;
    const phone = npName ? clean(np?.phone) : null;
    const company = npName ? clean(np?.company) : null;

    let name: string | null = null;
    let email: string | null = null;
    if (matched) {
      name = matched.name;
      email = clean(matched.email);
    } else if (np && npName) {
      name = npName;
      email = clean(np.email);
      if (!email && senderEmail && senderName && senderName.toLowerCase() === npName.toLowerCase()) {
        email = senderEmail;
      }
    } else {
      if (noticeSender) return counts;
      name = senderName ?? senderEmail;
      email = senderEmail;
    }
    // A system address (no-reply, e-signature service) is never a person's email.
    if (isSystemAddress(email)) email = null;
    if (!name) return counts;
    if (email && own.has(email.toLowerCase())) return counts;

    let contact: StoredContact | null = matched ?? findPerson(contacts, email, name);

    if (!contact) {
      // Never trusted on arrival: Andrew answers on the morning list (confirmed_at / trust_declined_at).
      const row = { user_id: userId, name, role, company, email, phone, confirmed_at: null, trust_declined_at: null };
      const { data, error } = await admin.from("work_contacts").insert(row).select(CONTACT_COLS).single();
      if (data && !error) {
        contact = data as StoredContact;
        counts.created++;
        writes.push({ table: "work_contacts", rowId: contact.id, action: "insert", before: null, after: { ...contact } });
      } else if (isConflict(error)) {
        contacts = await loadContacts(admin, userId);
        contact = contacts ? findPerson(contacts, email, name) : null;
      } else {
        console.warn("[people-from-email] work_contacts insert failed:", error?.code ?? "");
      }
    } else {
      const patch: Record<string, string> = {};
      if (company && blank(contact.company)) patch.company = company;
      if (phone && blank(contact.phone)) patch.phone = phone;
      if (Object.keys(patch).length > 0) {
        const before = { ...contact };
        const { data, error } = await admin
          .from("work_contacts")
          .update(patch)
          .eq("id", contact.id)
          .eq("user_id", userId)
          .select(CONTACT_COLS)
          .single();
        if (data && !error) {
          // The row as saved (the trigger moved updated_at), so undo matches it.
          contact = data as StoredContact;
          writes.push({ table: "work_contacts", rowId: contact.id, action: "update", before, after: { ...contact } });
        } else {
          console.warn("[people-from-email] work_contacts update failed:", error?.code ?? "");
        }
      }
    }

    // Linked to this deal file already, under any role: not linked again.
    if (contact && (await alreadyOnDealFile(admin, userId, dealFileId, contact.id))) contact = null;

    if (contact) {
      const party = { user_id: userId, deal_file_id: dealFileId, work_contact_id: contact.id, role };
      const { data, error } = await admin.from("deal_parties").insert(party).select("*").single();
      if (data && !error) {
        counts.linked++;
        writes.push({ table: "deal_parties", rowId: String((data as { id: string }).id), action: "insert", before: null, after: { ...(data as Record<string, unknown>) } });
      } else if (!isConflict(error)) {
        console.warn("[people-from-email] deal_parties insert failed:", error?.code ?? "");
      }
    }
  } catch (err) {
    console.warn("[people-from-email] failed:", err instanceof Error ? err.name : "unknown");
  } finally {
    await recordAssistantWrites(admin, userId, message.graph_id, "people", writes);
  }
  return counts;
}
