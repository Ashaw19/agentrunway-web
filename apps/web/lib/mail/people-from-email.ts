/**
 * People I work with, from one email on a deal. Finds (or creates) the person
 * the email is from and links them to the deal. Never Andrew, never a client.
 * Every insert and update is recorded in the AI activity ledger. Never throws
 * on a unique conflict: that means the row already exists.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { WorkContact, WorkContactRole } from "@agent-runway/core/types/database";
import { findWorkContactMatch } from "../work-contacts";
import { recordAssistantWrites, type AssistantWrite } from "./assistant-writes";
import type { MailUnderstanding } from "./understanding";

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

type StoredContact = Pick<WorkContact, "id" | "name" | "email" | "role" | "company" | "phone">;
const CONTACT_COLS = "id, name, email, role, company, phone";

const clean = (v: string | null | undefined): string | null => {
  const t = v?.trim();
  return t ? t : null;
};
const blank = (v: string | null | undefined) => !v || !v.trim();
const isConflict = (e: { code?: string } | null) => e?.code === "23505";

async function loadContacts(admin: SupabaseClient, userId: string): Promise<StoredContact[]> {
  const { data } = await admin.from("work_contacts").select(CONTACT_COLS).eq("user_id", userId);
  return (data as StoredContact[] | null) ?? [];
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
  const none = { created: 0, linked: 0 };

  const role = ROLE_MAP[understanding.senderRole];
  if (!role) return none;
  if (understanding.contact.matchedClientId) return none;

  const own = new Set(input.ownAddresses.map((a) => a.trim().toLowerCase()));
  const senderEmail = clean(message.from_address);
  const senderName = clean(message.from_name);

  let contacts = await loadContacts(admin, userId);
  const matchedId = understanding.contact.matchedWorkContactId;
  const matched = matchedId ? contacts.find((c) => c.id === matchedId) ?? null : null;

  let name: string | null = null;
  let email: string | null = null;
  let phone: string | null = null;
  let company: string | null = null;

  if (matched) {
    name = matched.name;
    email = clean(matched.email);
  } else {
    const np = understanding.contact.newPerson;
    const npName = clean(np?.name);
    if (np && npName) {
      name = npName;
      phone = clean(np.phone);
      company = clean(np.company);
      email = clean(np.email);
      if (!email && senderEmail && senderName && senderName.toLowerCase() === npName.toLowerCase()) {
        email = senderEmail;
      }
    } else {
      name = senderName ?? senderEmail;
      email = senderEmail;
    }
  }
  if (!name) return none;
  if (email && own.has(email.toLowerCase())) return none;

  const writes: AssistantWrite[] = [];
  let created = 0;
  let linked = 0;

  let contact: StoredContact | null = matched ?? findWorkContactMatch(contacts as WorkContact[], email, name);

  if (!contact) {
    const row = { user_id: userId, name, role, company, email, phone };
    const { data, error } = await admin.from("work_contacts").insert(row).select(CONTACT_COLS).single();
    if (data && !error) {
      contact = data as StoredContact;
      created++;
      writes.push({ table: "work_contacts", rowId: contact.id, action: "insert", before: null, after: { ...row, ...contact } });
    } else if (isConflict(error)) {
      contacts = await loadContacts(admin, userId);
      contact = findWorkContactMatch(contacts as WorkContact[], email, name);
    } else {
      console.warn("[people-from-email] work_contacts insert failed:", error?.code ?? "");
    }
  } else {
    const patch: Record<string, string> = {};
    if (company && blank(contact.company)) patch.company = company;
    if (phone && blank(contact.phone)) patch.phone = phone;
    if (Object.keys(patch).length > 0) {
      const before = { ...contact };
      const { error } = await admin.from("work_contacts").update(patch).eq("id", contact.id).eq("user_id", userId);
      if (!error) {
        contact = { ...contact, ...patch };
        writes.push({ table: "work_contacts", rowId: contact.id, action: "update", before, after: { ...contact } });
      } else {
        console.warn("[people-from-email] work_contacts update failed:", error.code ?? "");
      }
    }
  }

  if (contact) {
    const party = { user_id: userId, deal_file_id: dealFileId, work_contact_id: contact.id, role };
    const { data, error } = await admin.from("deal_parties").insert(party).select("id").single();
    if (data && !error) {
      linked++;
      writes.push({ table: "deal_parties", rowId: String((data as { id: string }).id), action: "insert", before: null, after: { ...party, ...(data as object) } });
    } else if (!isConflict(error)) {
      console.warn("[people-from-email] deal_parties insert failed:", error?.code ?? "");
    }
  }

  await recordAssistantWrites(admin, userId, message.graph_id, "people", writes);
  return { created, linked };
}
