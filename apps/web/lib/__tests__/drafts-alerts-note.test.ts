import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { draftsAlertsAllFailed, draftsAlertsNote } from "../mail/drafts-alerts-note";

describe("draftsAlertsNote", () => {
  it("always shows drafts and alerts", () => {
    expect(draftsAlertsNote({ drafts: 0, alerts: 0, cleared: 0, errors: 0 })).toBe(", 0 drafts, 0 alerts");
  });
  it("adds cleared only when above zero", () => {
    expect(draftsAlertsNote({ drafts: 2, alerts: 3, cleared: 1, errors: 0 })).toBe(", 2 drafts, 3 alerts, 1 cleared");
  });
  it("adds errors only when above zero", () => {
    expect(draftsAlertsNote({ drafts: 1, alerts: 1, cleared: 0, errors: 2 })).toBe(
      ", 1 drafts, 1 alerts, 2 draft/alert errors",
    );
  });
  it("puts cleared before errors", () => {
    expect(draftsAlertsNote({ drafts: 1, alerts: 1, cleared: 4, errors: 2 })).toBe(
      ", 1 drafts, 1 alerts, 4 cleared, 2 draft/alert errors",
    );
  });
  it("notes a thrown failure", () => {
    expect(draftsAlertsNote(null)).toBe(", drafts and alerts failed");
  });
});

describe("draftsAlertsAllFailed", () => {
  it("is true when there were errors and nothing was drafted, alerted or cleared", () => {
    expect(draftsAlertsAllFailed({ drafts: 0, alerts: 0, cleared: 0, errors: 1 })).toBe(true);
    expect(draftsAlertsAllFailed({ drafts: 0, alerts: 0, cleared: 0, errors: 5 })).toBe(true);
  });
  it("is false when anything got done, even with errors", () => {
    expect(draftsAlertsAllFailed({ drafts: 1, alerts: 0, cleared: 0, errors: 3 })).toBe(false);
    expect(draftsAlertsAllFailed({ drafts: 0, alerts: 1, cleared: 0, errors: 3 })).toBe(false);
    expect(draftsAlertsAllFailed({ drafts: 0, alerts: 0, cleared: 1, errors: 3 })).toBe(false);
  });
  it("is false for a quiet run with no errors", () => {
    expect(draftsAlertsAllFailed({ drafts: 0, alerts: 0, cleared: 0, errors: 0 })).toBe(false);
  });
  it("is false when the step threw (the note says so; like document reading, a throw alone is not an error outcome)", () => {
    expect(draftsAlertsAllFailed(null)).toBe(false);
  });
});

describe("the mail-sync route uses it", () => {
  it("turns the heartbeat to error when the drafts and alerts runner all failed", () => {
    const src = readFileSync(join(__dirname, "../../app/api/cron/mail-sync/route.ts"), "utf8");
    expect(src).toMatch(/draftsAlertsAllFailed\(/);
    expect(src).toMatch(/docsAllFailed \|\| draftsAllFailed \? "error"/);
  });
});
