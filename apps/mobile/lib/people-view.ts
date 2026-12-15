/**
 * People I work with on the phone: which saved people a filter and a search
 * show, and the links behind Call, Text, Email and Website. Pure: no React,
 * no Supabase. The roles, sides and search fields are core's
 * (core/lib/work-contacts.ts), the same ones web's People page uses.
 */

import type { WorkContact } from "@agent-runway/core/types/database";
import { isRealtorRole, workContactSearchFields } from "@agent-runway/core/lib/work-contacts";

/** Everyone, a role, or realtors on / off Andrew's team. */
export type PeopleFilter = "all" | "realtors" | "team" | "other_brokerages";

export const PEOPLE_FILTERS: readonly PeopleFilter[] = ["all", "realtors", "team", "other_brokerages"];

export function matchesFilter(person: Pick<WorkContact, "role" | "on_my_team">, filter: PeopleFilter): boolean {
  if (filter === "all") return true;
  if (!isRealtorRole(person.role)) return false;
  if (filter === "team") return person.on_my_team;
  if (filter === "other_brokerages") return !person.on_my_team;
  return true;
}

/** The people a filter and a search show, by name. */
export function visiblePeople<T extends WorkContact>(people: T[], filter: PeopleFilter, query: string): T[] {
  const needle = query.trim().toLowerCase();
  return people
    .filter((p) => matchesFilter(p, filter))
    .filter((p) => !needle || workContactSearchFields(p).some((f) => (f ?? "").toLowerCase().includes(needle)))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Digits and a leading + only, so "(506) 555-0100 ext" dials. Null when nothing is left. */
function dialable(phone: string | null | undefined): string | null {
  const raw = (phone ?? "").trim();
  if (!raw) return null;
  const digits = raw.replace(/[^\d+]/g, "").replace(/(?!^)\+/g, "");
  return digits.replace(/\+/g, "").length >= 3 ? digits : null;
}

export function telUrl(phone: string | null | undefined): string | null {
  const d = dialable(phone);
  return d ? `tel:${d}` : null;
}

/** Opens Messages to this number. Nothing is sent. */
export function smsUrl(phone: string | null | undefined): string | null {
  const d = dialable(phone);
  return d ? `sms:${d}` : null;
}

export function mailUrl(email: string | null | undefined): string | null {
  const e = (email ?? "").trim();
  return e && e.includes("@") ? `mailto:${e}` : null;
}

/** A saved website as a link: "www.example.ca" opens as https://www.example.ca. */
export function websiteUrl(website: string | null | undefined): string | null {
  const w = (website ?? "").trim();
  if (!w || /\s/.test(w)) return null;
  if (/^https?:\/\//i.test(w)) return w;
  if (/^[a-z][a-z0-9+.-]*:/i.test(w)) return null;
  return `https://${w}`;
}
