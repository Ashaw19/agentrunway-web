import { describe, it, expect } from "vitest";
import type { MorningList, MorningQuestion } from "@agent-runway/core/lib/morning-list-types";
import {
  sinceLabel,
  isListEmpty,
  businessEnabled,
  receiptToastText,
  receiptAnswerBody,
  orderedQuestions,
  needsCategoryPicker,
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
  });
});

describe("receiptToastText", () => {
  it("explains a business answer that added no expense", () => {
    expect(receiptToastText("business", false)).toBe(
      "Answered. No expense added: it matches one already in Agent Runway.",
    );
  });
  it("is plain otherwise", () => {
    expect(receiptToastText("business", true)).toBe("Answered.");
    expect(receiptToastText("personal", false)).toBe("Answered.");
  });
});

describe("orderedQuestions", () => {
  it("keeps receipts before flags, stable", () => {
    const f = q({ kind: "unsure_match", id: "f1" });
    const r = q({ id: "r2" });
    expect(orderedQuestions([f, r]).map((x) => x.id)).toEqual(["r2", "f1"]);
  });
});
