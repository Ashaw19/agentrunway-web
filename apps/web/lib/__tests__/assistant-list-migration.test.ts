/**
 * Migration 00209: the morning list's "Done" time. Reads the SQL text and
 * checks the one new user_settings column.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.resolve(HERE, "../../supabase/migrations/00209_assistant_list_done.sql");

/** Migration text without -- comments, lower-cased, whitespace collapsed. */
function code(): string {
  return readFileSync(FILE, "utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

describe("migration 00209 user_settings.assistant_list_done_at", () => {
  it("adds the nullable timestamp", () => {
    expect(code()).toMatch(
      /alter table public\.user_settings add column if not exists assistant_list_done_at timestamptz null/,
    );
  });

  it("adds nothing else", () => {
    const c = code();
    expect(c.match(/add column/g)).toHaveLength(1);
    expect(c).not.toContain("create table");
    expect(c).not.toContain("create policy");
    expect(c).not.toContain("grant ");
  });

  it("never deletes rows or drops anything", () => {
    const c = code();
    expect(c).not.toContain("delete from");
    expect(c).not.toContain("drop ");
    expect(c).not.toMatch(/\bupdate public\./);
  });
});
