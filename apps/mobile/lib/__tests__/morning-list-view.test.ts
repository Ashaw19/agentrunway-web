/**
 * The phone's morning list helpers (lib/morning-list-view.ts): reading the
 * route's body, question order, when Business can be pressed, the
 * receipt-answer request body, which "Answered" line shows, and how one undo
 * reply becomes the shared undo sequence's result. Every row is made up.
 */
import { describe, expect, it } from "vitest";
import type { MorningEmailEntry, MorningList, MorningQuestion } from "@agent-runway/core/lib/morning-list-types";
import {
  answeredTextKey,
  businessEnabled,
  isListEmpty,
  needsCategoryPicker,
  orderedQuestions,
  receiptAnswerBody,
  toMorningList,
  undoPostResult,
} from "../morning-list-view";

const receipt = (over: Partial<MorningQuestion> = {}): MorningQuestion => ({
  kind: "receipt",
  id: "00000000-0000-4000-8000-00000000000a",
  title: "Business or personal? Paper Shop $45.20",
  detail: "Fri 11 Dec",
  categoryKey: null,
  vendor: "Paper Shop",
  ...over,
});

const flag = (over: Partial<MorningQuestion> = {}): MorningQuestion => ({
  kind: "unsure_match",
  id: "00000000-0000-4000-8000-00000000000b",
  title: "Which client is this?",
  detail: "Re: the house on Elm",
  categoryKey: null,
  vendor: null,
  ...over,
});

const email = (over: Partial<MorningEmailEntry> = {}): MorningEmailEntry => ({
  graphId: "g-1",
  who: "Sam Example",
  subject: "Offer accepted",
  receivedAt: "2026-12-10T13:00:00.000Z",
  lines: ["Added a note to Sam Example"],
  replyDrafted: false,
  taxRelated: false,
  undoParts: ["mail:g-1:memory:0"],
  ...over,
});

const list = (over: Partial<MorningList> = {}): MorningList => ({
  since: "2026-12-09T14:00:00.000Z",
  questions: [],
  emails: [],
  ...over,
});

describe("toMorningList", () => {
  it("keeps a well-formed body", () => {
    const body = list({ questions: [receipt()], emails: [email()], truncated: true });
    expect(toMorningList(JSON.parse(JSON.stringify(body)))).toEqual(body);
  });

  it("refuses a body that is not a list", () => {
    expect(toMorningList(null)).toBeNull();
    expect(toMorningList({ error: "Unauthorized" })).toBeNull();
    expect(toMorningList({ since: "2026-12-09T14:00:00.000Z", questions: "x", emails: [] })).toBeNull();
    expect(toMorningList({ since: 3, questions: [], emails: [] })).toBeNull();
  });

  it("drops a question or an email that is missing what the screen reads", () => {
    const body = {
      since: "2026-12-09T14:00:00.000Z",
      questions: [receipt(), { kind: "receipt" }, null],
      emails: [email(), { graphId: "g-2" }, email({ graphId: "g-3", lines: "x" as unknown as string[] })],
    };
    const out = toMorningList(body);
    expect(out?.questions).toEqual([receipt()]);
    expect(out?.emails).toEqual([email()]);
  });
});

describe("isListEmpty", () => {
  it("is empty with no questions and no emails", () => {
    expect(isListEmpty(list())).toBe(true);
    expect(isListEmpty(list({ questions: [flag()] }))).toBe(false);
    expect(isListEmpty(list({ emails: [email()] }))).toBe(false);
  });
});

describe("orderedQuestions", () => {
  it("puts receipts first and keeps the server's order otherwise", () => {
    const f1 = flag({ id: "f1" });
    const r1 = receipt({ id: "r1" });
    const f2 = flag({ id: "f2", kind: "signing_link" });
    const r2 = receipt({ id: "r2" });
    expect(orderedQuestions([f1, r1, f2, r2]).map((q) => q.id)).toEqual(["r1", "r2", "f1", "f2"]);
  });
});

describe("the category picker and Business", () => {
  it("shows the picker only for a receipt with no stored category", () => {
    expect(needsCategoryPicker(receipt())).toBe(true);
    expect(needsCategoryPicker(receipt({ categoryKey: "office_supplies" }))).toBe(false);
    expect(needsCategoryPicker(flag())).toBe(false);
  });

  it("enables Business once there is a category, stored or picked", () => {
    expect(businessEnabled(receipt(), null)).toBe(false);
    expect(businessEnabled(receipt(), "office_supplies")).toBe(true);
    expect(businessEnabled(receipt({ categoryKey: "meals_client" }), null)).toBe(true);
  });
});

describe("receiptAnswerBody", () => {
  it("sends the picked category with a business answer when none is stored", () => {
    expect(receiptAnswerBody(receipt(), "business", true, "office_supplies")).toEqual({
      receiptId: receipt().id,
      decision: "business",
      always: true,
      categoryKey: "office_supplies",
    });
  });

  it("leaves the category out when it is stored, or the answer is personal", () => {
    expect(receiptAnswerBody(receipt({ categoryKey: "meals_client" }), "business", false, "office_supplies")).toEqual({
      receiptId: receipt().id,
      decision: "business",
      always: false,
    });
    expect(receiptAnswerBody(receipt(), "personal", true, "office_supplies")).toEqual({
      receiptId: receipt().id,
      decision: "personal",
      always: true,
    });
  });
});

describe("answeredTextKey", () => {
  it("says no expense was added only for a business answer that made none", () => {
    expect(answeredTextKey("business", false)).toBe("morningList.answeredNoExpense");
    expect(answeredTextKey("business", true)).toBe("morningList.answered");
    expect(answeredTextKey("personal", false)).toBe("morningList.answered");
  });
});

describe("undoPostResult", () => {
  it("is ok only for a 2xx reply that says ok", () => {
    expect(undoPostResult(true, { ok: true, status: "undone", message: "Undone." })).toEqual({
      ok: true,
      status: "undone",
      message: "Undone.",
    });
    expect(undoPostResult(true, { ok: false, status: "refused", message: "That changed since." }).ok).toBe(false);
  });

  it("keeps the route's status and message on a refusal", () => {
    expect(undoPostResult(false, { ok: false, status: "refused", message: "The deal changed since." })).toEqual({
      ok: false,
      status: "refused",
      message: "The deal changed since.",
    });
    expect(undoPostResult(false, { error: "Missing toolCallId" })).toEqual({
      ok: false,
      status: "failed",
      message: "Missing toolCallId",
    });
  });

  it("passes 'already' through, which the shared sequence counts as done", () => {
    expect(undoPostResult(false, { ok: false, status: "already", message: "Already undone." }).status).toBe("already");
  });

  it("leaves the message empty when the reply has none, so the screen shows its own", () => {
    expect(undoPostResult(false, null)).toEqual({ ok: false, status: "failed", message: "" });
    expect(undoPostResult(true, {})).toEqual({ ok: false, status: "undone", message: "" });
  });
});
