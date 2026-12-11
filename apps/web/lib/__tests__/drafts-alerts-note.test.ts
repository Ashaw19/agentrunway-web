import { describe, expect, it } from "vitest";
import { draftsAlertsNote } from "../mail/drafts-alerts-note";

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
