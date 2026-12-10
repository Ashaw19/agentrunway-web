/**
 * Migration 00198: mail intake tables, the Vault token and the held
 * 5-minute schedule.
 *
 * Reads the migration text and checks the parts that keep mail safe:
 * RLS on both tables, no write policies on mail_messages (only the service
 * role writes), a token check function that only the service role can run,
 * and a schedule that is created switched off. The token itself lives in
 * Vault and must never appear in the file.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.resolve(
  HERE,
  "../../supabase/migrations/00198_mail_intake.sql",
);

function sql(): string {
  return readFileSync(FILE, "utf8");
}

/** Migration text without -- comments, lower-cased, whitespace collapsed. */
function code(): string {
  return sql()
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/** Every CREATE POLICY statement, one string each. */
function policies(): string[] {
  return code().match(/create policy [^;]*;/g) ?? [];
}

describe("00198 mail intake migration", () => {
  it("creates both mail tables", () => {
    expect(code()).toMatch(/create table if not exists public\.mail_messages/);
    expect(code()).toMatch(/create table if not exists public\.mail_sync_state/);
  });

  it("turns on row level security on both tables", () => {
    const matches = code().match(/enable row level security/g) ?? [];
    expect(matches.length).toBe(2);
    expect(code()).toMatch(/alter table public\.mail_messages enable row level security/);
    expect(code()).toMatch(/alter table public\.mail_sync_state enable row level security/);
  });

  it("gives mail_messages a select-own policy and no write policies", () => {
    const onMessages = policies().filter((p) => p.includes(" on public.mail_messages "));
    expect(onMessages.length).toBeGreaterThan(0);
    for (const p of onMessages) {
      expect(p).not.toMatch(/for (insert|update|delete|all)/);
      expect(p).toMatch(/for select/);
      expect(p).toMatch(/user_id = \(select auth\.uid\(\)\)/);
    }
  });

  it("gives mail_sync_state a select-own policy only", () => {
    const onState = policies().filter((p) => p.includes(" on public.mail_sync_state "));
    expect(onState.length).toBeGreaterThan(0);
    for (const p of onState) {
      expect(p).not.toMatch(/for (insert|update|delete|all)/);
      expect(p).toMatch(/user_id = \(select auth\.uid\(\)\)/);
    }
  });

  it("stores each Graph message once per account", () => {
    expect(code()).toMatch(/unique \(user_id, graph_id\)/);
    expect(code()).toMatch(/primary key \(user_id, folder\)/);
  });

  it("keeps folder and status to the agreed values", () => {
    expect(code()).toMatch(/check \(folder in \('inbox', ?'sent'\)\)/);
    expect(code()).toMatch(
      /check \(status in \('pending', ?'skipped', ?'understood', ?'error'\)\)/,
    );
  });

  it("lets only the service role run the token check", () => {
    const c = code();
    expect(c).toMatch(/create or replace function public\.fn_check_mail_sync_token\(p_token text\)/);
    expect(c).toMatch(/security definer/);
    expect(c).toMatch(/set search_path = public, vault/);
    expect(c).toMatch(
      /revoke all on function public\.fn_check_mail_sync_token\(text\) from public, anon, authenticated/,
    );
    expect(c).toMatch(
      /grant execute on function public\.fn_check_mail_sync_token\(text\) to service_role/,
    );
  });

  it("creates the Vault secret only when absent", () => {
    const c = code();
    expect(c).toMatch(/mail_sync_token/);
    expect(c).toMatch(/vault\.create_secret\(encode\((extensions\.)?gen_random_bytes\(32\), ?'hex'\), ?'mail_sync_token'\)/);
    expect(c).toMatch(/if not exists \(select 1 from vault\.secrets where name = 'mail_sync_token'\)/);
  });

  it("schedules the 5-minute call to the mail-sync route, held off", () => {
    const c = code();
    expect(c).toMatch(/cron\.schedule\(/);
    expect(c).toContain("'mail-sync-every-5-min'");
    expect(c).toContain("'*/5 * * * *'");
    expect(c).toContain("https://agentrunway.ca/api/cron/mail-sync");
    expect(c).toMatch(/timeout_milliseconds := 290000/);
    expect(c).toMatch(/cron\.unschedule\(/);
    expect(c).toMatch(/cron\.alter_job\([^)]*active := false/);
  });

  it("never holds a literal token", () => {
    expect(sql()).not.toMatch(/[0-9a-f]{64}/i);
  });
});

describe("migration 00201: processing status and claim time", () => {
  const text = readFileSync(path.resolve(HERE, "../../supabase/migrations/00201_mail_processing_status.sql"), "utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .toLowerCase()
    .replace(/\s+/g, " ");

  it("adds 'processing' to the status check and keeps the old values", () => {
    expect(text).toContain("drop constraint if exists mail_messages_status_check");
    expect(text).toContain(
      "check (status in ('pending', 'processing', 'skipped', 'understood', 'error'))",
    );
  });

  it("adds claimed_at", () => {
    expect(text).toContain("add column if not exists claimed_at timestamptz");
  });

  it("lets only the service role delete sync state, and grants nothing to signed-in users", () => {
    expect(text).toContain("grant delete on public.mail_sync_state to service_role");
    expect(text).not.toMatch(/grant [^;]* to [^;]*(authenticated|anon)/);
  });
});
