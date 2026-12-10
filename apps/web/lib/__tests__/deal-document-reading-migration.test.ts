/**
 * Migration 00205: deal document reading. Reads the SQL text and checks the
 * read queue columns, the deal_conditions table and its grants, and the
 * widened assistant_flags kind check.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.resolve(HERE, "../../supabase/migrations/00205_deal_document_reading.sql");

/** Migration text without -- comments, lower-cased, whitespace collapsed. */
function code(): string {
  return readFileSync(FILE, "utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

describe("migration 00205 deal_documents columns", () => {
  it("adds the seven columns with their defaults", () => {
    const c = code();
    expect(c).toMatch(
      /add column if not exists read_status text not null default 'pending' check \(read_status in \('pending', 'read', 'failed', 'skipped'\)\)/,
    );
    expect(c).toContain("add column if not exists read_attempts int not null default 0");
    expect(c).toContain("add column if not exists read_at timestamptz null");
    expect(c).toContain("add column if not exists summary text null");
    expect(c).toContain("add column if not exists doc_date date null");
    expect(c).toMatch(
      /add column if not exists doc_type_source text not null default 'assistant' check \(doc_type_source in \('user', 'assistant'\)\)/,
    );
    expect(c).toContain("add column if not exists reading jsonb null");
  });

  it("indexes the pending queue and marks hand-picked types as user", () => {
    const c = code();
    expect(c).toContain("on public.deal_documents (read_status) where read_status = 'pending'");
    expect(c).toMatch(/set doc_type_source = 'user' where source = 'manual' and doc_type <> 'other'/);
  });
});

describe("migration 00205 deal_conditions", () => {
  it("lists the 13 condition kinds in order", () => {
    const c = code();
    expect(c).toContain(
      "check (kind in ( 'inspection', 'financing', 'insurance', 'appraisal', 'water', 'septic', 'wett', 'radon', 'condo_documents', 'survey', 'lawyer_review', 'sale_of_buyer_property', 'other' ))",
    );
  });

  it("is unique per deal file, kind and label", () => {
    expect(code()).toContain("unique (deal_file_id, kind, label)");
  });

  it("keeps the document references on delete set null", () => {
    const c = code();
    expect(c).toContain("source_document_id uuid null references public.deal_documents(id) on delete set null");
    expect(c).toContain("satisfied_by_document_id uuid null references public.deal_documents(id) on delete set null");
  });

  it("enables RLS with a select-own policy only", () => {
    const c = code();
    expect(c).toContain("alter table public.deal_conditions enable row level security");
    const policies = c.match(/create policy [^;]*;/g) ?? [];
    const mine = policies.filter((p) => p.includes("public.deal_conditions"));
    expect(mine.length).toBe(1);
    expect(mine[0]).toContain("for select to authenticated");
  });

  it("grants authenticated SELECT only", () => {
    const c = code();
    expect(c).toContain("revoke all on public.deal_conditions from anon, authenticated, service_role");
    expect(c).toContain("grant select on public.deal_conditions to authenticated");
    expect(c).toContain("grant select, insert, update on public.deal_conditions to service_role");
    expect(c).not.toMatch(/grant [^;]*(insert|update|delete)[^;]* on public\.deal_conditions to authenticated/);
  });
});

describe("migration 00205 assistant_flags", () => {
  it("adds document_change to the kind check", () => {
    const c = code();
    expect(c).toContain("drop constraint if exists assistant_flags_kind_check");
    expect(c).toContain(
      "check (kind in ('discrepancy', 'signing_link', 'unsure_match', 'document_change'))",
    );
  });
});
