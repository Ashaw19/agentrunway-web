import { describe, expect, it } from "vitest";
import {
  confidenceLabel,
  flagKindLabel,
  flagView,
  dealLabel,
  factKindLabel,
  normaliseUnderstanding,
  truncateError,
  senderRoleLabel,
  skipReasonLabel,
  whoLabel,
  type MailReviewItem,
} from "../mail/review-display";

describe("skipReasonLabel", () => {
  it("words every skip reason", () => {
    expect(skipReasonLabel("no_reply_sender")).toBe("From a no-reply address");
    expect(skipReasonLabel("newsletter")).toBe("Newsletter");
    expect(skipReasonLabel("own_alert")).toBe("Your own alert");
    expect(skipReasonLabel("self")).toBe("Sent to yourself");
  });
  it("falls back for unknown or missing reasons", () => {
    expect(skipReasonLabel("weird")).toBe("Skipped");
    expect(skipReasonLabel(null)).toBe("Skipped");
  });
});

describe("confidenceLabel", () => {
  it("flags only low confidence", () => {
    expect(confidenceLabel("low")).toBe("Not sure");
    expect(confidenceLabel("medium")).toBeNull();
    expect(confidenceLabel("high")).toBeNull();
    expect(confidenceLabel(undefined)).toBeNull();
  });
});

describe("kind and role labels", () => {
  it("uses plain words", () => {
    expect(factKindLabel("closing_date")).toBe("Closing date");
    expect(factKindLabel("nope")).toBe("Other");
    expect(senderRoleLabel("co_op_agent")).toBe("Other agent");
    expect(senderRoleLabel("nope")).toBe("Other");
  });
});

describe("who and deal lines", () => {
  const base = {
    names: { client: null, workContact: null, deal: null },
    understanding: {
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null },
    },
  } as unknown as MailReviewItem;
  it("prefers a matched client, then work contact, then new person", () => {
    expect(whoLabel({ ...base, names: { ...base.names, client: "Test Client" } })).toBe("Test Client");
    expect(whoLabel({ ...base, names: { ...base.names, workContact: { name: "Test Lawyer", role: "lawyer" } } })).toBe("Test Lawyer");
    const np = {
      ...base,
      understanding: { contact: { newPerson: { name: "Pat Example" } } },
    } as unknown as MailReviewItem;
    expect(whoLabel(np)).toBe("New person: Pat Example");
    expect(whoLabel(base)).toBe("Nobody in your contacts");
  });
  it("says No deal when none", () => {
    expect(dealLabel(base)).toBe("No deal");
    expect(dealLabel({ ...base, names: { ...base.names, deal: "1 Test St" } })).toBe("1 Test St");
  });
});

describe("normaliseUnderstanding", () => {
  it("fills every field for minimal or legacy values without throwing", () => {
    for (const v of [{}, { facts: "x" }, { deal: { ref: "bad" }, confidence: null, contact: 5 }]) {
      const u = normaliseUnderstanding(v)!;
      expect(u.confidence).toEqual({ contact: "low", deal: "low" });
      expect(u.facts).toEqual([]);
      expect(u.documents).toEqual([]);
      expect(u.personalDetails).toEqual([]);
      expect(u.senderRole).toBe("other");
      expect(u.deal.ref).toBeNull();
      expect(u.receipt).toBeNull();
      expect(u.signingNotice).toBeNull();
      expect(u.draftReply).toBeNull();
      expect(u.replyOwed).toBe(false);
      expect(u.contact.newPerson).toBeNull();
    }
  });
  it("returns null for non-objects and keeps good data", () => {
    expect(normaliseUnderstanding(null)).toBeNull();
    expect(normaliseUnderstanding("x")).toBeNull();
    const u = normaliseUnderstanding({
      senderRole: "lawyer",
      deal: { ref: { transactionId: "t1" }, evidence: "e" },
      signingNotice: { documentName: "d" },
      facts: [{ kind: "price", value: "$1", quote: "q" }, 3],
      confidence: { contact: "high", deal: "medium" },
    })!;
    expect(u.senderRole).toBe("lawyer");
    expect(u.deal.ref).toEqual({ transactionId: "t1" });
    expect(u.signingNotice?.signedBy).toEqual([]);
    expect(u.facts).toHaveLength(1);
    expect(u.confidence.deal).toBe("medium");
  });
  it("an understanding stored before leads has lead null; a stored lead is kept and tidied", () => {
    expect(normaliseUnderstanding({ senderRole: "client" })!.lead).toBeNull();
    expect(normaliseUnderstanding({ lead: "x" })!.lead).toBeNull();
    expect(normaliseUnderstanding({ lead: { email: "a@example.test" } })!.lead).toBeNull();
    expect(normaliseUnderstanding({ lead: { name: "Sam Sample", email: "sam@example.test", side: "seller", phone: 5 } })!.lead).toEqual({
      name: "Sam Sample", email: "sam@example.test", phone: null, property: null, message: null, side: "seller", source: null,
    });
    expect(normaliseUnderstanding({ lead: { name: "Sam Sample", side: "maybe" } })!.lead!.side).toBe("unknown");
  });
});

describe("truncateError", () => {
  it("cuts to 140 characters", () => {
    expect(truncateError("a".repeat(200)).length).toBe(143);
    expect(truncateError("short")).toBe("short");
    expect(truncateError(null)).toBe("");
  });
});

describe("flagKindLabel", () => {
  it("uses plain words", () => {
    expect(flagKindLabel("discrepancy")).toBe("Dates or prices don't match");
    expect(flagKindLabel("signing_link")).toBe("Signed copy only by link");
    expect(flagKindLabel("unsure_match")).toBe("Not sure which deal");
    expect(flagKindLabel("nope")).toBe("Needs a look");
  });
});

describe("flagView", () => {
  it("reads a discrepancy", () => {
    const v = flagView("discrepancy", { field: "closing_date", inAgentRunway: "2026-01-05", inEmail: "2026-01-12", quote: "closing moved to Jan 12" });
    expect(v.quote).toBe("closing moved to Jan 12");
    expect(v.lines).toEqual(["Closing date: Agent Runway has 2026-01-05, the email says 2026-01-12."]);
  });
  it("reads a signing link", () => {
    const v = flagView("signing_link", { documentName: "Form 200", signedBy: ["Pat Buyer", "Sam Seller"] });
    expect(v.quote).toBeNull();
    expect(v.lines).toEqual(["Form 200", "Signed by Pat Buyer, Sam Seller"]);
  });
  it("survives missing or wrong-shaped details", () => {
    expect(flagView("discrepancy", null)).toEqual({ lines: [], quote: null });
    expect(flagView("signing_link", { documentName: 5, signedBy: "x" })).toEqual({ lines: [], quote: null });
    expect(flagView("discrepancy", { quote: "  " }).quote).toBeNull();
  });
});

import { replyStatus } from "../mail/review-display";

describe("replyStatus", () => {
  it("is nothing without a draft or reply", () => {
    expect(replyStatus({ draftState: "none", draftWebLink: null, repliedAt: null })).toBeNull();
    expect(replyStatus({ draftState: "failed", draftWebLink: "https://x.test/d", repliedAt: null })).toBeNull();
  });
  it("links a created draft only to an https address", () => {
    expect(replyStatus({ draftState: "created", draftWebLink: "https://outlook.office.com/d/1", repliedAt: null })).toEqual({
      kind: "drafted",
      href: "https://outlook.office.com/d/1",
    });
    expect(replyStatus({ draftState: "created", draftWebLink: "javascript:alert(1)", repliedAt: null })).toEqual({
      kind: "drafted",
      href: null,
    });
    expect(replyStatus({ draftState: "created", draftWebLink: null, repliedAt: null })).toEqual({ kind: "drafted", href: null });
  });
  it("says replied when a reply is recorded", () => {
    expect(replyStatus({ draftState: "created", draftWebLink: "https://a.test/d", repliedAt: "2026-12-12T10:00:00Z" })).toEqual({
      kind: "replied",
    });
    expect(replyStatus({ draftState: "none", draftWebLink: null, repliedAt: "2026-12-12T10:00:00Z" })).toEqual({ kind: "replied" });
  });
});
