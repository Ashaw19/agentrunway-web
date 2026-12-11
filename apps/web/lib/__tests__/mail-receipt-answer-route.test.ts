/** POST /api/assistant/receipt-answer: auth, body checks and status codes. Made-up data only. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, answerReceipt, tokenFor, rateCalls } = vi.hoisted(() => ({
  state: { user: true as boolean, allowed: true as boolean },
  rateCalls: [] as unknown[][],
  answerReceipt: vi.fn(),
  tokenFor: vi.fn(() => async () => null),
}));

vi.mock("@/lib/supabase/request-user", () => ({
  getRequestUser: async () => (state.user ? { user: { id: "user-1" }, supabase: {} } : null),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: () => ({}) }) }));
vi.mock("@/lib/mail/outlook-token", () => ({ outlookTokenForUser: tokenFor }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: async (...args: unknown[]) => (rateCalls.push(args), { allowed: state.allowed }),
  rateLimitHeaders: () => ({ "Retry-After": "30" }),
}));
vi.mock("@/lib/mail/receipt-answer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mail/receipt-answer")>()),
  answerReceipt,
}));

import { POST, maxDuration } from "@/app/api/assistant/receipt-answer/route";
import { ALREADY_ANSWERED, PICK_CATEGORY, RECEIPT_NOT_FOUND } from "@/lib/mail/receipt-answer";

const ID = "8f2d6c1e-4b7a-4c3d-9e1f-2a3b4c5d6e7f";

function post(body: unknown) {
  return POST(new Request("http://localhost/api/assistant/receipt-answer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

beforeEach(() => {
  state.user = true;
  state.allowed = true;
  rateCalls.length = 0;
  answerReceipt.mockReset();
  answerReceipt.mockResolvedValue({ ok: true, settled: 2, expenseMade: false, noExpenseReason: "duplicate" });
});

describe("POST /api/assistant/receipt-answer", () => {
  it("401 without a signed-in user", async () => {
    state.user = false;
    const res = await post({ receiptId: ID, decision: "business" });
    expect(res.status).toBe(401);
    expect(answerReceipt).not.toHaveBeenCalled();
  });

  it("400 on a bad body", async () => {
    for (const body of ["not json", { receiptId: "nope", decision: "business" }, { receiptId: ID, decision: "maybe" }, { receiptId: ID, decision: "business", always: "yes" }]) {
      const res = await post(body);
      expect(res.status).toBe(400);
    }
    expect(answerReceipt).not.toHaveBeenCalled();
  });

  it("200 with the settled count; always defaults to true and the user id comes from the session", async () => {
    const res = await post({ receiptId: ID, decision: "business", categoryKey: "office_supplies", userId: "someone-else" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, settled: 2, expenseMade: false, noExpenseReason: "duplicate" });
    const [deps, input] = answerReceipt.mock.calls[0]!;
    expect(deps.userId).toBe("user-1");
    expect(deps).not.toHaveProperty("now");
    expect(tokenFor).toHaveBeenCalledWith(expect.anything(), "user-1");
    expect(input).toEqual({ receiptId: ID, decision: "business", always: true, categoryKey: "office_supplies" });
  });

  it("404 for a receipt not found or already answered; 400 when a category is missing", async () => {
    for (const [error, status] of [[RECEIPT_NOT_FOUND, 404], [ALREADY_ANSWERED, 404], [PICK_CATEGORY, 400]] as const) {
      answerReceipt.mockResolvedValueOnce({ ok: false, error });
      const res = await post({ receiptId: ID, decision: "business", always: false });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ ok: false, error });
    }
  });

  it("409 with the reason when the bill may already be in Agent Runway; confirm: true is passed on", async () => {
    const reason = "You have a recurring expense for this vendor";
    answerReceipt.mockResolvedValueOnce({ ok: false, needsConfirm: true, reason });
    const res = await post({ receiptId: ID, decision: "business" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, needsConfirm: true, reason });
    expect(answerReceipt.mock.calls[0]![1]).not.toHaveProperty("confirm");

    await post({ receiptId: ID, decision: "business", confirm: true });
    expect(answerReceipt.mock.calls[1]![1]).toMatchObject({ confirm: true });
    expect((await post({ receiptId: ID, decision: "business", confirm: "yes" })).status).toBe(400);
  });

  it("429 when rate limited, keyed on the session user; up to 60 seconds to run", async () => {
    state.allowed = false;
    const res = await post({ receiptId: ID, decision: "personal" });
    expect(res.status).toBe(429);
    expect(answerReceipt).not.toHaveBeenCalled();
    expect(rateCalls[0]![0]).toBe("user-1");
    expect(maxDuration).toBe(60);
  });

  it("500 with a plain message when the answer throws", async () => {
    answerReceipt.mockRejectedValueOnce(new Error("[receipt-answer] mail_receipts read failed: 57014"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post({ receiptId: ID, decision: "personal" });
    err.mockRestore();
    expect(res.status).toBe(500);
    expect((await res.json()).ok).toBe(false);
  });
});
