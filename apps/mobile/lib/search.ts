/**
 * What the Search tab finds: clients, people you work with, potential deals
 * (the pipeline, listing appointments, referrals) and deals from every year.
 * Pure. Earlier years' deals come from stores/older-deals-store.ts, never
 * from the data store's `transactions`: every this-year total reads that list.
 */
import type { WorkContact } from "@agent-runway/core/types/database";
import type { Client, PipelineDeal, Transaction } from "../stores/data-store";
import { visiblePeople } from "./people-view";
import { opportunityMatches, type OpenOpportunity } from "./potential-deals";

/** Rows shown per group. A longer group says how many it holds. */
export const SEARCH_LIMIT = 15;

export interface SearchInput {
  clients: Client[];
  people: WorkContact[];
  pipeline: PipelineDeal[];
  opportunities: OpenOpportunity[];
  /** This year's and earlier years' deals. */
  deals: Transaction[];
}

export interface Found<T> {
  rows: T[];
  total: number;
}

export interface SearchResults {
  clients: Found<Client>;
  people: Found<WorkContact>;
  potential: Found<PipelineDeal | OpenOpportunity>;
  deals: Found<Transaction>;
}

const digitsOf = (s: string) => s.replace(/\D/g, "");

/** "506 555 0101", "(506) 555-0101" and "5065550101" are one number. */
function phoneMatches(phone: string | null | undefined, q: string): boolean {
  if (!phone || !/^[\d\s()+.-]+$/.test(q)) return false;
  const digits = digitsOf(q);
  return digits.length >= 3 && digitsOf(phone).includes(digits);
}

export function searchAll(input: SearchInput, query: string): SearchResults | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const has = (...fields: (string | null | undefined)[]) => fields.some((f) => !!f && f.toLowerCase().includes(q));
  const found = <T,>(rows: T[]): Found<T> => ({ rows: rows.slice(0, SEARCH_LIMIT), total: rows.length });

  const named = new Set(visiblePeople(input.people, "all", q).map((p) => p.id));
  const seen = new Set<string>();
  return {
    // A name that matches comes before an email address or phone number that does.
    clients: found(
      input.clients
        .filter((c) => has(c.name, c.email, c.phone) || phoneMatches(c.phone, q))
        .sort((a, b) => Number(has(b.name)) - Number(has(a.name))),
    ),
    people: found(input.people.filter((p) => named.has(p.id) || phoneMatches(p.phone, q))),
    potential: found([
      ...input.pipeline.filter((d) => has(d.address, d.client_name)),
      ...input.opportunities.filter((o) => opportunityMatches(o, q)),
    ]),
    deals: found(
      input.deals
        .filter((d) => has(d.address, d.client_name))
        .filter((d) => !seen.has(d.id) && !!seen.add(d.id))
        .sort((a, b) => b.date.localeCompare(a.date)),
    ),
  };
}
