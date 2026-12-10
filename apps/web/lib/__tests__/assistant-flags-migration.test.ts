/**
 * Migration 00203: assistant_flags (email assistant part 3).
 * Reads the migration text. Flags are written by the server only (service
 * role); the agent can read them and dismiss them, never insert or delete.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.resolve(HERE, "../../supabase/migrations/00203_assistant_flags.sql");

const code = readFileSync(FILE, "utf8")
  .split("\n")
  .map((l) => l.replace(/--.*$/, ""))
  .join("\n")
  .toLowerCase()
  .replace(/\s+/g, " ");
const policies = code.match(/create policy [^;]*;/g) ?? [];

describe("migration 00203 assistant_flags", () => {
  it("creates the table with its checks and foreign keys", () => {
    expect(code).toContain("create table if not exists public.assistant_flags");
    expect(code).toContain("references auth.users(id) on delete cascade");
    expect(code).toContain("check (kind in ('discrepancy', 'signing_link', 'unsure_match'))");
    expect(code).toContain("check (status in ('open', 'dismissed'))");
    expect(code).toContain("deal_file_id uuid null references public.deal_files(id) on delete set null");
    expect(code).toContain("mail_message_id uuid null references public.mail_messages(id) on delete set null");
    expect(code).toContain("details jsonb not null default '{}'");
  });

  it("is unique per user, kind, message and title, even with no message", () => {
    expect(code).toMatch(
      /create unique index if not exists \w+ on public\.assistant_flags \(user_id, kind, mail_message_id, title\) nulls not distinct/,
    );
  });

  it("keeps updated_at current", () => {
    expect(code).toContain("before update on public.assistant_flags");
    expect(code).toContain("execute function update_updated_at()");
  });

  it("enables RLS: select and update own only, no insert or delete policy", () => {
    expect(code).toContain("alter table public.assistant_flags enable row level security");
    expect(policies).toHaveLength(2);
    const sel = policies.find((p) => p.includes("for select"))!;
    const upd = policies.find((p) => p.includes("for update"))!;
    expect(sel).toContain("user_id = (select auth.uid())");
    expect(upd).toContain("using (user_id = (select auth.uid()))");
    expect(upd).toContain("with check (user_id = (select auth.uid()))");
    expect(policies.some((p) => /for (insert|delete|all)/.test(p))).toBe(false);
    expect(policies.every((p) => p.includes("to authenticated"))).toBe(true);
  });

  it("grants: nothing to anon, select and update to authenticated, no delete anywhere", () => {
    expect(code).toContain("revoke all on public.assistant_flags from anon, authenticated, service_role");
    expect(code).toContain("grant select on public.assistant_flags to authenticated");
    expect(code).toContain("grant update (status) on public.assistant_flags to authenticated");
    expect(code).toContain("grant select, insert, update on public.assistant_flags to service_role");
    expect(code).not.toMatch(/grant [^;]*(delete|truncate|all)[^;]* on public\.assistant_flags/);
  });
});
