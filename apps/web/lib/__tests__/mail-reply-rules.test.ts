import { describe, expect, it } from "vitest";
import type { MailUnderstanding } from "@/lib/mail/understanding";
import {
  addBusinessDays,
  alertAt,
  displayName,
  needsDraft,
  receiptQuestionTitle,
  replyAlertTitle,
  replyNeededTitle,
  unansweredDue,
  unansweredTitle,
} from "@/lib/mail/reply-rules";

function u(over: Partial<MailUnderstanding> = {}): MailUnderstanding {
  return { senderRole: "client", replyOwed: true, draftReply: "Thanks, I will call you.", ...over } as MailUnderstanding;
}
const base = { folder: "inbox", from_address: "pat@example.test" as string | null, applied_at: "2026-12-01T12:00:00Z", draft_state: "none" as const, understanding: u() };

describe("needsDraft", () => {
  it("is true for a client inbox email", () => expect(needsDraft(base)).toBe(true));
  it.each(["personal", "receipt_or_bill", "e_signature_service"] as const)("is false for %s", (r) => {
    expect(needsDraft({ ...base, understanding: u({ senderRole: r }) })).toBe(false);
  });
  it("is false for a notice-only sender (Touchbase) even when the stored understanding owes a reply", () => {
    expect(needsDraft({ ...base, from_address: "touchbase@telmatik.com", understanding: u({ senderRole: "co_op_agent" }) })).toBe(false);
    expect(needsDraft({ ...base, from_address: " TOUCHBASE@telmatik.com " })).toBe(false);
  });
  it("is false for sent, unapplied, drafted, no reply owed, empty draft, no understanding", () => {
    expect(needsDraft({ ...base, folder: "sent" })).toBe(false);
    expect(needsDraft({ ...base, applied_at: null })).toBe(false);
    expect(needsDraft({ ...base, draft_state: "created" })).toBe(false);
    expect(needsDraft({ ...base, understanding: u({ replyOwed: false }) })).toBe(false);
    expect(needsDraft({ ...base, understanding: u({ draftReply: "  " }) })).toBe(false);
    expect(needsDraft({ ...base, understanding: u({ draftReply: null }) })).toBe(false);
    expect(needsDraft({ ...base, understanding: null })).toBe(false);
  });
});

describe("alertAt", () => {
  it("adds 5 minutes in the day", () => {
    expect(alertAt(new Date("2026-12-10T18:00:00Z")).toISOString()).toBe("2026-12-10T18:05:00.000Z"); // 14:00 AST
  });
  it("waits for 07:30 next day after 21:00", () => {
    expect(alertAt(new Date("2026-12-11T02:30:00Z")).toISOString()).toBe("2026-12-11T11:30:00.000Z"); // 22:30 AST -> 07:30 AST
  });
  it("waits for 07:30 next day when now + 5 minutes lands at or after 21:00", () => {
    // 20:57 AST Mon 14 Dec = 00:57Z 15 Dec -> 21:02 would be in quiet hours -> 07:30 AST 15 Dec = 11:30Z
    expect(alertAt(new Date("2026-12-15T00:57:00Z")).toISOString()).toBe("2026-12-15T11:30:00.000Z");
    // 20:55 AST -> exactly 21:00 -> next morning
    expect(alertAt(new Date("2026-12-15T00:55:00Z")).toISOString()).toBe("2026-12-15T11:30:00.000Z");
    // 20:54 AST -> 20:59, still in the day
    expect(alertAt(new Date("2026-12-15T00:54:00Z")).toISOString()).toBe("2026-12-15T00:59:00.000Z");
  });
  it("clamps across the Atlantic day boundary in summer (ADT) too", () => {
    // 20:58 ADT Thu 9 Jul 2026 = 23:58Z -> 07:30 ADT Fri 10 Jul = 10:30Z
    expect(alertAt(new Date("2026-07-09T23:58:00Z")).toISOString()).toBe("2026-07-10T10:30:00.000Z");
  });
  it("waits for 07:30 same day before 07:00", () => {
    expect(alertAt(new Date("2026-12-10T09:00:00Z")).toISOString()).toBe("2026-12-10T11:30:00.000Z"); // 05:00 AST
  });
  it("is daylight saving aware across the November change", () => {
    // Sat Nov 1 2025 22:30 ADT (01:30Z Nov 2) -> Sun Nov 2 07:30 AST (after fall back) = 11:30Z
    expect(alertAt(new Date("2025-11-02T01:30:00Z")).toISOString()).toBe("2025-11-02T11:30:00.000Z");
    // Nov 1 22:30 ADT stays on ADT day: 07:30 ADT would be 10:30Z; check summer day
    expect(alertAt(new Date("2026-07-10T01:30:00Z")).toISOString()).toBe("2026-07-10T10:30:00.000Z");
  });
});

describe("business days", () => {
  it("adds across a weekend keeping wall-clock time", () => {
    // Fri Dec 11 2026 18:00 AST = 22:00Z
    expect(addBusinessDays("2026-12-11T22:00:00Z", 2).toISOString()).toBe("2026-12-15T22:00:00.000Z");
  });
  it("starts counting from Monday for a weekend start", () => {
    // Sat Dec 12 2026 10:00 AST = 14:00Z -> Mon + 2 = Wed Dec 16
    expect(addBusinessDays("2026-12-12T14:00:00Z", 2).toISOString()).toBe("2026-12-16T14:00:00.000Z");
  });
  it("keeps wall-clock time across the November change", () => {
    // Fri Oct 31 2025 12:00 ADT = 15:00Z; +2 = Tue Nov 4 12:00 AST = 16:00Z
    expect(addBusinessDays("2025-10-31T15:00:00Z", 2).toISOString()).toBe("2025-11-04T16:00:00.000Z");
  });
  it("unansweredDue follows the rule", () => {
    const rec = "2026-12-11T22:00:00Z"; // Fri 18:00
    expect(unansweredDue(rec, new Date("2026-12-13T22:00:00Z"))).toBe(false);
    expect(unansweredDue(rec, new Date("2026-12-14T21:00:00Z"))).toBe(false);
    expect(unansweredDue(rec, new Date("2026-12-15T22:00:00Z"))).toBe(true);
    expect(unansweredDue(rec, new Date("2026-12-26T22:00:00Z"))).toBe(false); // 15 days
  });
});

describe("names and titles", () => {
  it("displayName", () => {
    expect(displayName("  Pat Lee ", "pat@example.test")).toBe("Pat Lee");
    expect(displayName("", "pat@example.test")).toBe("pat");
    expect(displayName(null, null)).toBe("someone");
  });
  it("titles", () => {
    expect(replyAlertTitle("Pat")).toBe("Reply drafted for Pat");
    expect(unansweredTitle("Pat")).toBe("Still waiting on a reply: Pat");
    expect(receiptQuestionTitle("Acme", 1234.5)).toBe("Business or personal? Acme $1,234.50");
    expect(receiptQuestionTitle("Acme", 9)).toBe("Business or personal? Acme $9.00");
  });
  it("reply needed when there is no draft", () => {
    expect(replyNeededTitle("Pat")).toBe("Reply needed: Pat");
  });
  it("receipt title leaves the amount out when it is 0 or not a number", () => {
    expect(receiptQuestionTitle("Acme", 0)).toBe("Business or personal? Acme");
    expect(receiptQuestionTitle("Acme", Number.NaN)).toBe("Business or personal? Acme");
    expect(receiptQuestionTitle("Acme", Number.POSITIVE_INFINITY)).toBe("Business or personal? Acme");
  });
});
