import { describe, it, expect } from "vitest";
import type { MorningEmailEntry, MorningList, MorningQuestion } from "@agent-runway/core/lib/morning-list-types";
import {
  COMPACT_EMAILS,
  DONE_TEXT,
  cardView,
  confirmText,
  sinceLabel,
  isListEmpty,
  businessEnabled,
  receiptToastText,
  receiptAnswerBody,
  orderedQuestions,
  needsCategoryPicker,
  morningLinkHref,
  contactTrustToastText,
} from "@/lib/assistant/morning-list-view";

const q = (over: Partial<MorningQuestion> = {}): MorningQuestion => ({
  kind: "receipt", id: "r1", title: "Business or personal? Acme $45.20", detail: null,
  categoryKey: null, vendor: "Acme", ...over,
});

describe("sinceLabel", () => {
  it("prints the instant in Atlantic time", () => {
    // 2026-12-10T14:30:00Z = 10:30 AM Atlantic (UTC-4 in winter is -4: AST)
    expect(sinceLabel("2026-12-10T14:30:00Z")).toBe("Since Thursday 10 December, 10:30 AM Atlantic");
  });
});

describe("isListEmpty", () => {
  const base: MorningList = { since: "2026-12-10T14:30:00Z", questions: [], emails: [] };
  it("is empty with no questions and no emails", () => expect(isListEmpty(base)).toBe(true));
  it("is not empty with a question", () => expect(isListEmpty({ ...base, questions: [q()] })).toBe(false));
});

describe("category picker and Business enablement", () => {
  it("shows the picker only when no stored category", () => {
    expect(needsCategoryPicker(q())).toBe(true);
    expect(needsCategoryPicker(q({ categoryKey: "office" }))).toBe(false);
  });
  it("disables Business until a category exists", () => {
    expect(businessEnabled(q(), null)).toBe(false);
    expect(businessEnabled(q(), "office")).toBe(true);
    expect(businessEnabled(q({ categoryKey: "office" }), null)).toBe(true);
  });
});

describe("receiptAnswerBody", () => {
  it("sends the picked category only when the receipt has none", () => {
    expect(receiptAnswerBody(q(), "business", true, "office")).toEqual({
      receiptId: "r1", decision: "business", always: true, categoryKey: "office",
    });
    expect(receiptAnswerBody(q({ categoryKey: "fuel" }), "business", false, "office")).toEqual({
      receiptId: "r1", decision: "business", always: false,
    });
    expect(receiptAnswerBody(q(), "personal", true, null)).toEqual({
      receiptId: "r1", decision: "personal", always: true,
    });
    expect(receiptAnswerBody(q({ categoryKey: "fuel" }), "business", true, null, true)).toEqual({
      receiptId: "r1", decision: "business", always: true, confirm: true,
    });
  });
});

describe("receiptToastText", () => {
  it("says why a business answer added no expense", () => {
    expect(receiptToastText("business", "duplicate")).toBe("Answered. No expense added: it matches one already in Agent Runway.");
    expect(receiptToastText("business", "undone")).toBe("Answered. No expense added: you undid it earlier.");
    expect(receiptToastText("business", "no_total")).toBe("Answered. Add the expense by hand: Agent Runway couldn't read the total.");
  });
  it("is plain otherwise", () => {
    expect(receiptToastText("business", null)).toBe("Answered.");
    expect(receiptToastText("personal", null)).toBe("Answered.");
  });
  it("has no dashes", () => {
    for (const r of ["duplicate", "undone", "no_total", null] as const) expect(receiptToastText("business", r)).not.toMatch(/[–—]/);
  });
});

describe("confirmText and Done", () => {
  it("asks before adding a bill that may already be in Agent Runway", () => {
    expect(confirmText("a recurring expense for this vendor")).toBe(
      "This may already be in Agent Runway: a recurring expense for this vendor. Add it anyway?",
    );
  });
  it("says Done was saved", () => expect(DONE_TEXT).toBe("Marked done."));
});

describe("cardView", () => {
  const email = (i: number): MorningEmailEntry => ({
    graphId: `g${i}`, who: "Pat", subject: "Hi", receivedAt: "2026-12-10T14:30:00Z", lines: [], replyDrafted: false, taxRelated: false, undoParts: [],
  });
  const list = (emails: number, questions = 0): MorningList => ({
    since: "2026-12-10T14:30:00Z",
    questions: Array.from({ length: questions }, (_, i) => q({ id: `r${i}` })),
    emails: Array.from({ length: emails }, (_, i) => email(i)),
  });

  it("on the dashboard: every question, the first 5 emails, and Show all when there are more", () => {
    const v = cardView(list(7, 8), true);
    expect(COMPACT_EMAILS).toBe(5);
    expect(v.hidden).toBe(false);
    expect(v.questions).toHaveLength(8);
    expect(v.emails.map((e) => e.graphId)).toEqual(["g0", "g1", "g2", "g3", "g4"]);
    expect(v.showAll).toBe(true);
    expect(cardView(list(5), true).showAll).toBe(false);
  });

  it("on the dashboard: nothing at all when there is nothing to show", () => {
    expect(cardView(list(0, 0), true).hidden).toBe(true);
  });

  it("on the assistant page: the whole list, and the empty state", () => {
    const v = cardView(list(7), false);
    expect(v.emails).toHaveLength(7);
    expect(v.showAll).toBe(false);
    expect(cardView(list(0), false)).toMatchObject({ hidden: false, empty: true });
  });
});

describe("orderedQuestions", () => {
  it("keeps receipts before flags, stable", () => {
    const f = q({ kind: "unsure_match", id: "f1" });
    const r = q({ id: "r2" });
    expect(orderedQuestions([f, r]).map((x) => x.id)).toEqual(["r2", "f1"]);
  });
});

describe("morningLinkHref", () => {
  it("opens the client's profile, the deals tabs, expenses or people", () => {
    expect(morningLinkHref({ kind: "client", id: "c 1" })).toBe("/crm?client=c%201");
    expect(morningLinkHref({ kind: "pipeline" })).toBe("/transactions?tab=pipeline");
    expect(morningLinkHref({ kind: "deals" })).toBe("/transactions");
    expect(morningLinkHref({ kind: "expenses" })).toBe("/expenses");
    expect(morningLinkHref({ kind: "people" })).toBe("/people");
  });
});

describe("contactTrustToastText", () => {
  it("says what a Yes and a No mean", () => {
    expect(contactTrustToastText(true)).toBe("Saved. Closing dates they email about will be updated for you.");
    expect(contactTrustToastText(false)).toBe("Saved. Their closing-date emails will stay notes for you.");
  });
});

describe("already counted", () => {
  it("toasts that the receipt was filed, not added", async () => {
    const { receiptToastText, CONFIRM_CHOICES } = await import("@/lib/assistant/morning-list-view");
    expect(receiptToastText("already_counted", "already_counted")).toBe("Filed with your receipts. No expense added: it's already counted.");
    expect(CONFIRM_CHOICES).toEqual({ addAnyway: "Add anyway", alreadyCounted: "Already counted", cancel: "Cancel" });
  });

  it("the filed-receipt wording says why each one is not an expense", async () => {
    const { countedInText } = await import("@/lib/receipts/filed-receipts");
    expect(countedInText("recurring", "QuickBooks")).toBe("Counted in your recurring expense QuickBooks");
    expect(countedInText("recurring", null)).toBe("Counted in your recurring expenses");
    expect(countedInText("already_in_ar", null)).toBe("Already in Agent Runway");
    expect(countedInText("not_added", null)).toBe("Not added as an expense: its total couldn't be read");
  });
});
