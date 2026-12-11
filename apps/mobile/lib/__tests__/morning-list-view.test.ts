/**
 * The phone's morning list helpers (lib/morning-list-view.ts): reading the
 * route's body, question order, when Business can be pressed, the
 * receipt-answer request body, which "Answered" line shows, and how one undo
 * reply becomes the shared undo sequence's result. Every row is made up.
 */
import { describe, expect, it } from "vitest";
import type { MorningEmailEntry, MorningList, MorningQuestion } from "@agent-runway/core/lib/morning-list-types";
import {
  morningLinkRoute,
  answeredTextKey,
  confirmAlertText,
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
  lines: [{ text: "Added a note to Sam Example", link: { kind: "client", id: "client-1" } }],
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
      emails: [email(), { graphId: "g-2" }, email({ graphId: "g-3", lines: "x" as unknown as MorningEmailEntry["lines"] })],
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
  it("says why a business answer added no expense", () => {
    expect(answeredTextKey("business", "duplicate")).toBe("morningList.answeredDuplicate");
    expect(answeredTextKey("business", "undone")).toBe("morningList.answeredUndone");
    expect(answeredTextKey("business", "no_total")).toBe("morningList.answeredNoTotal");
  });
  it("is plain otherwise", () => {
    expect(answeredTextKey("business", null)).toBe("morningList.answered");
    expect(answeredTextKey("personal", null)).toBe("morningList.answered");
  });
});

describe("confirmAlertText", () => {
  it("puts a short title on the Alert and the sentence, with the reason, in its message", () => {
    const t = (key: string, opts?: Record<string, unknown>) => `${key}${opts ? JSON.stringify(opts) : ""}`;
    expect(confirmAlertText("a recurring expense for this vendor", t)).toEqual({
      title: "morningList.confirmTitle",
      message: 'morningList.mayBeInAR{"reason":"a recurring expense for this vendor"}',
      cancel: "morningList.cancel",
      confirm: "morningList.addAnyway",
      counted: "morningList.alreadyCounted",
    });
  });
});

describe("receiptAnswerBody after Add anyway", () => {
  it("sends confirm only once Andrew said add it anyway", () => {
    expect(receiptAnswerBody(receipt({ categoryKey: "fuel" }), "business", true, null, true)).toEqual({
      receiptId: receipt().id, decision: "business", always: true, confirm: true,
    });
    expect(receiptAnswerBody(receipt({ categoryKey: "fuel" }), "business", true, null)).not.toHaveProperty("confirm");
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

describe("line links", () => {
  it("reads each line's link, keeps a bare string line (an older server) without one, and drops a bad link", () => {
    const body = {
      since: "2026-12-09T14:00:00.000Z",
      questions: [],
      emails: [
        email({
          lines: [
            { text: "a", link: { kind: "deals" } },
            "b" as unknown as MorningEmailEntry["lines"][number],
            { text: "c", link: { kind: "client" } } as unknown as MorningEmailEntry["lines"][number],
            { text: "d", link: { kind: "somewhere" } } as unknown as MorningEmailEntry["lines"][number],
          ],
        }),
      ],
    };
    expect(toMorningList(body)?.emails[0]!.lines).toEqual([
      { text: "a", link: { kind: "deals" } },
      { text: "b", link: null },
      { text: "c", link: null },
      { text: "d", link: null },
    ]);
  });

  it("drops an email whose line has no text", () => {
    const body = { since: "2026-12-09T14:00:00.000Z", questions: [], emails: [email({ lines: [{ link: null }] as unknown as MorningEmailEntry["lines"] })] };
    expect(toMorningList(body)?.emails).toEqual([]);
  });

  it("opens a client's profile, the Deals tab or Expenses; people have no phone screen", () => {
    expect(morningLinkRoute({ kind: "client", id: "c 1" })).toBe("/clients?clientId=c%201");
    expect(morningLinkRoute({ kind: "pipeline" })).toBe("/deals");
    expect(morningLinkRoute({ kind: "deals" })).toBe("/deals");
    expect(morningLinkRoute({ kind: "expenses" })).toBe("/money?view=expenses");
    expect(morningLinkRoute({ kind: "people" })).toBeNull();
    expect(morningLinkRoute(null)).toBeNull();
  });

  it("keeps a contact question", () => {
    const q = { kind: "contact", id: "wc-1", title: "Let Lee Lawyer (Lawyer) update closing dates?", detail: "lee@law.example. Saved from an email.", categoryKey: null, vendor: null };
    expect(toMorningList({ since: "2026-12-09T14:00:00.000Z", questions: [q], emails: [] })?.questions).toEqual([q]);
  });
});

describe("already counted and filed receipts", () => {
  it("reads already_counted and picks its strings key", async () => {
    const { toNoExpenseReason, answeredTextKey } = await import("../morning-list-view");
    expect(toNoExpenseReason("already_counted")).toBe("already_counted");
    expect(answeredTextKey("already_counted", "already_counted")).toBe("morningList.answeredCounted");
  });

  it("reads the filed list, keeping only https file links, and says why each is not an expense", async () => {
    const { toFiledReceipts, countedInKey } = await import("../filed-receipts-view");
    const rows = toFiledReceipts({
      receipts: [
        { id: "f1", vendor: "Intuit", receiptDate: "2026-12-11", total: 25.3, countedIn: "recurring", recurringName: "QuickBooks", fileUrl: "https://x.test/f1" },
        { id: "f2", vendor: "Bell", receiptDate: null, total: null, countedIn: "not_added", recurringName: null, fileUrl: "javascript:alert(1)" },
        { id: "f3", vendor: "Bad", countedIn: "nonsense" },
      ],
    });
    expect(rows.map((r) => r.id)).toEqual(["f1", "f2"]);
    expect(rows[1]!.fileUrl).toBeNull();
    expect(countedInKey(rows[0]!)).toEqual({ key: "filedReceipts.countedInNamed", opts: { name: "QuickBooks" } });
    expect(countedInKey(rows[1]!)).toEqual({ key: "filedReceipts.notAdded" });
    expect(toFiledReceipts(null)).toEqual([]);
  });
});
