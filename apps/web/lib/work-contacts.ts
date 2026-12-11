// People the agent works with (inspectors, lenders, lawyers...). Pure values
// and checks only (no server or browser APIs), so it is testable and the email
// pipeline can reuse findWorkContactMatch later.

import type { WorkContact, WorkContactRole } from "@agent-runway/core/types/database";

export const WORK_CONTACT_ROLES: { id: WorkContactRole; label: string }[] = [
  { id: "inspector", label: "Inspector" },
  { id: "lender", label: "Lender" },
  { id: "mortgage_broker", label: "Mortgage broker" },
  { id: "lawyer", label: "Lawyer" },
  { id: "co_op_agent", label: "Other agent" },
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
