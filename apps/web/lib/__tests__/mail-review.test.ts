import { describe, expect, it } from "vitest";
import {
  confidenceLabel,
  dealLabel,
  factKindLabel,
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
