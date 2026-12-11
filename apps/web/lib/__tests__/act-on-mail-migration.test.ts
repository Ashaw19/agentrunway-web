/**
 * Migration 00207: act on mail. Reads the SQL text and checks the apply
 * tracking columns, the two new tables, their RLS, and the widened
 * assistant_flags kind check.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.resolve(HERE, "../../supabase/migrations/00207_act_on_mail.sql");

/** Migration text without -- comments, lower-cased, whitespace collapsed. */
function code(): string {
  return readFileSync(FILE, "utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

describe("migration 00207 mail_messages apply tracking", () => {
  it("adds the three columns", () => {
    const c = code();
    expect(c).toContain("add column if not exists applied_at timestamptz");
    expect(c).toContain("add column if not exists apply_error text");
    expect(c).toContain("add column if not exists apply_attempts int not null default 0");
  });

  it("indexes the unapplied understood rows", () => {
    expect(code()).toMatch(
      /create index if not exists \w+ on public\.mail_messages \(user_id, understood_at\) where status = 'understood' and applied_at is null/,
    );
  });

  it("stamps only already-understood mail", () => {
    expect(code()).toContain(
      "update public.mail_messages set applied_at = now() where status = 'understood' and applied_at is null",
    );
  });
});

describe("migration 00207 mail_receipts and vendor_rules", () => {
  it("creates both tables with row level security", () => {
    const c = code();
    expect(c).toContain("create table if not exists public.mail_receipts");
    expect(c).toContain("create table if not exists public.vendor_rules");
    expect(c).toContain("alter table public.mail_receipts enable row level security");
    expect(c).toContain("alter table public.vendor_rules enable row level security");
  });

  it("has no insert, update or delete policy on either", () => {
    const c = code();
    expect(c).not.toMatch(/create policy [^;]* for (insert|update|delete|all)/);
    expect(c).toMatch(/create policy "mail_receipts_select_own" on public\.mail_receipts for select/);
    expect(c).toMatch(/create policy "vendor_rules_select_own" on public\.vendor_rules for select/);
  });

  it("grants authenticated no write access", () => {
    expect(code()).not.toMatch(/grant [^;]*\b(insert|update|delete)\b[^;]* to [^;]*authenticated/);
  });

  it("keeps expense_id a plain uuid with no foreign key to receipt_expenses", () => {
    const c = code();
    expect(c).not.toContain("references public.receipt_expenses");
    expect(c).toContain("expense_id uuid null,");
  });

  it("makes a receipt unique per message", () => {
    expect(code()).toContain("unique (user_id, mail_message_id)");
  });

  it("limits decision values", () => {
    const c = code();
    expect(c).toContain("check (decision in ('business', 'personal', 'ask'))");
    expect(c).toContain("check (decided_by in ('assistant', 'vendor_rule', 'andrew'))");
    expect(c).toContain("check (decision in ('business', 'personal'))");
    expect(c).toContain("primary key (user_id, vendor_key)");
  });
});

describe("migration 00207 assistant_flags kind", () => {
  it("re-adds the check with every kind", () => {
    const c = code();
    expect(c).toContain("drop constraint if exists assistant_flags_kind_check");
    expect(c).toContain(
      "check (kind in ('discrepancy', 'signing_link', 'unsure_match', 'document_change', 'condition_email'))",
    );
  });
});

describe("migration 00207 is non-destructive", () => {
  it("never deletes rows or drops a table", () => {
    const c = code();
    expect(c).not.toContain("delete from");
    expect(c).not.toContain("drop table");
  });
});
