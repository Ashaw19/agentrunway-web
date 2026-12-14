/** Migration 00214: assistant_alerts allows kind 'notice'. Reads the SQL text. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.resolve(HERE, "../../supabase/migrations/00214_assistant_alert_notice_kind.sql");

/** Migration text without -- comments, lower-cased, whitespace collapsed. */
function code(): string {
  return readFileSync(FILE, "utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

describe("migration 00214 assistant_alerts kind notice", () => {
  it("replaces the kind check with one that also allows notice, re-runnably", () => {
    const c = code();
    expect(c).toContain("alter table public.assistant_alerts drop constraint if exists assistant_alerts_kind_check");
    expect(c).toContain(
      "alter table public.assistant_alerts add constraint assistant_alerts_kind_check check (kind in ('reply', 'unanswered', 'flag', 'receipt_question', 'notice'))",
    );
    expect(c.indexOf("drop constraint")).toBeLessThan(c.indexOf("add constraint"));
  });
  it("touches nothing else", () => {
    expect(code()).not.toMatch(/\b(drop table|delete from|update |truncate|insert into)\b/);
  });
});
