/**
 * Migration 00208: drafts and alerts. Reads the SQL text and checks the draft
 * columns on mail_messages and the assistant_alerts table with its RLS.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.resolve(HERE, "../../supabase/migrations/00208_drafts_and_alerts.sql");

/** Migration text without -- comments, lower-cased, whitespace collapsed. */
function code(): string {
  return readFileSync(FILE, "utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

describe("migration 00208 mail_messages draft columns", () => {
  it("adds the five columns", () => {
    const c = code();
    expect(c).toContain(
      "add column if not exists draft_state text not null default 'none' check (draft_state in ('none', 'requesting', 'created', 'failed', 'skipped'))",
    );
    expect(c).toContain("add column if not exists draft_graph_id text null");
    expect(c).toContain("add column if not exists draft_web_link text null");
    expect(c).toContain("add column if not exists draft_attempts int not null default 0");
    expect(c).toContain("add column if not exists replied_at timestamptz null");
  });
});

describe("migration 00208 assistant_alerts", () => {
  it("creates the table with row level security", () => {
    const c = code();
    expect(c).toContain("create table if not exists public.assistant_alerts");
    expect(c).toContain("alter table public.assistant_alerts enable row level security");
  });

  it("has the columns and checks", () => {
    const c = code();
    expect(c).toContain("user_id uuid not null references auth.users(id) on delete cascade");
    expect(c).toContain("check (kind in ('reply', 'unanswered', 'flag', 'receipt_question'))");
    expect(c).toContain("source_id uuid not null");
    expect(c).toContain("event_id text null");
    expect(c).toContain("alert_at timestamptz not null");
    expect(c).toContain("check (status in ('pending', 'sent', 'failed', 'cleared'))");
    expect(c).toContain("attempts int not null default 0");
  });

  it("has no foreign key on source_id", () => {
    expect(code()).not.toMatch(/source_id uuid not null references/);
  });

  it("is unique per user, kind and source, and indexed by status", () => {
    const c = code();
    expect(c).toContain("unique (user_id, kind, source_id)");
    expect(c).toMatch(/create index if not exists \w+ on public\.assistant_alerts \(user_id, status\)/);
  });

  it("lets the agent only read own rows", () => {
    const c = code();
    expect(c).toMatch(/create policy "assistant_alerts_select_own" on public\.assistant_alerts for select to authenticated using \(user_id = \(select auth\.uid\(\)\)\)/);
    expect(c).not.toMatch(/create policy [^;]* for (insert|update|delete|all)/);
    expect(c).not.toMatch(/grant [^;]*\b(insert|update|delete)\b[^;]* to [^;]*authenticated/);
    expect(c).toContain("grant select, insert, update on public.assistant_alerts to service_role");
  });
});

describe("migration 00208 is non-destructive", () => {
  it("never deletes rows or drops a table", () => {
    const c = code();
    expect(c).not.toContain("delete from");
    expect(c).not.toContain("drop table");
    expect(c).not.toMatch(/\bupdate public\./);
  });
});
