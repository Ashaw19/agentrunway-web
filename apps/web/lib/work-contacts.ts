// People the agent works with (inspectors, lenders, lawyers...). Pure values
// and checks only (no server or browser APIs), so it is testable and the email
// pipeline can reuse findWorkContactMatch later.

import type { AgentSide, WorkContact, WorkContactRole } from "@agent-runway/core/types/database";

/**
 * Other realtors. The id stays 'co_op_agent' (the email assistant, the trust
 * rules and saved rows use it); everywhere Andrew reads it, it is "Realtor".
 */
export const REALTOR_ROLE: WorkContactRole = "co_op_agent";

export function isRealtorRole(role: string | null | undefined): boolean {
  return role === REALTOR_ROLE;
}

export const WORK_CONTACT_ROLES: { id: WorkContactRole; label: string }[] = [
  { id: "co_op_agent", label: "Realtor" },
  { id: "inspector", label: "Inspector" },
  { id: "lender", label: "Lender" },
  { id: "mortgage_broker", label: "Mortgage broker" },
  { id: "lawyer", label: "Lawyer" },
  { id: "brokerage_admin", label: "Brokerage admin" },
  { id: "transaction_coordinator", label: "Transaction coordinator" },
  { id: "appraiser", label: "Appraiser" },
  { id: "contractor", label: "Contractor" },
  { id: "other", label: "Other" },
];

const ROLE_IDS: ReadonlySet<string> = new Set(WORK_CONTACT_ROLES.map((r) => r.id));

export function isWorkContactRole(value: unknown): value is WorkContactRole {
  return typeof value === "string" && ROLE_IDS.has(value);
}

export function workContactRoleLabel(role: string): string {
  return WORK_CONTACT_ROLES.find((r) => r.id === role)?.label ?? "Other";
}

export const AGENT_SIDES: { id: AgentSide; label: string }[] = [
  { id: "listing", label: "Listing agent" },
  { id: "buyer", label: "Buyer's agent" },
];

export function isAgentSide(value: unknown): value is AgentSide {
  return value === "listing" || value === "buyer";
}

/**
 * The role a person has on one deal: "Listing agent" or "Buyer's agent" for a
 * realtor whose side is known, otherwise their role's own label.
 */
export function dealRoleLabel(role: string, agentSide: string | null | undefined): string {
  if (isRealtorRole(role) && isAgentSide(agentSide)) {
    return AGENT_SIDES.find((s) => s.id === agentSide)!.label;
  }
  return workContactRoleLabel(role);
}

/**
 * The side the other realtor is usually on, from Andrew's side of the deal:
 * he works for the buyer, so they list it; he lists it, so they bring the
 * buyer. Null when he is on both sides or the side is not known.
 */
export function likelyOtherAgentSide(dealSide: string | null | undefined): AgentSide | null {
  if (dealSide === "buyer") return "listing";
  if (dealSide === "seller") return "buyer";
  return null;
}

/** The text fields a search over saved people looks in. */
export function workContactSearchFields(c: Pick<WorkContact, "name" | "company" | "email" | "phone"> & { office_phone?: string | null }): (string | null)[] {
  return [c.name, c.company, c.email, c.phone, c.office_phone ?? null];
}

/**
 * Roles whose emails may change a closing date, once Andrew trusts the person
 * (work_contacts.confirmed_at). Brokerage admin and transaction coordinator
 * both count as the brokerage's admin.
 */
export const TRUSTED_WORK_ROLES: ReadonlySet<string> = new Set([
  "lawyer",
  "lender",
  "mortgage_broker",
  "brokerage_admin",
  "transaction_coordinator",
  "co_op_agent",
]);

/** A role whose emails could change a closing date, so trust is worth asking about. */
export function isClosingDateRole(role: string): boolean {
  return TRUSTED_WORK_ROLES.has(role);
}

function normName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * The saved person an email address or name already belongs to. An email match
 * (ignoring case) wins; otherwise an exact name match ignoring case and extra
 * spaces. Returns null when nobody matches.
 */
export function findWorkContactMatch(
  contacts: WorkContact[],
  email: string | null,
  name: string,
): WorkContact | null {
  const e = email?.trim().toLowerCase();
  if (e) {
    const byEmail = contacts.find((c) => c.email?.trim().toLowerCase() === e);
    if (byEmail) return byEmail;
  }
  const n = normName(name);
  if (!n) return null;
  return contacts.find((c) => normName(c.name) === n) ?? null;
}
