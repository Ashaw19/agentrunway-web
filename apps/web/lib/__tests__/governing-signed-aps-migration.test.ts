/**
 * Migration 00206: governing signed APS. Reads the SQL text and checks the
 * widened deal_conditions status check and the one-time re-read of agreements.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.resolve(HERE, "../../supabase/migrations/00206_governing_signed_aps.sql");

/** Migration text without -- comments, lower-cased, whitespace collapsed. */
function code(): string {
  return readFileSync(FILE, "utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

describe("migration 00206 deal_conditions status", () => {
  it("drops the inline check by its Postgres name and re-adds it with replaced", () => {
    const c = code();
    expect(c).toContain(
      "alter table public.deal_conditions drop constraint if exists deal_conditions_status_check",
    );
    expect(c).toContain(
      "alter table public.deal_conditions add constraint deal_conditions_status_check check (status in ('open', 'fulfilled', 'waived', 'replaced'))",
    );
  });

  it("deletes no condition rows", () => {
    expect(code()).not.toMatch(/delete from public\.deal_conditions/);
  });
});

describe("migration 00206 re-read of agreements", () => {
  it("sets APS and amendment documents with a reading from before coSigned back to pending with no attempts", () => {
    expect(code()).toContain(
      "update public.deal_documents set read_status = 'pending', read_attempts = 0 " +
        "where doc_type in ('aps', 'amendment') and read_status in ('read', 'failed') " +
        "and reading is not null and not (reading ? 'cosigned');",
    );
  });

  it("is safe to run again: only readings without coSigned are queued", () => {
    const update = code().slice(code().indexOf("update public.deal_documents"));
    expect(update).toContain("not (reading ? 'cosigned')");
    expect(update).not.toMatch(/where read_status = 'read' and doc_type/);
  });
});
