/**
 * POST /api/mobile/receipts/scan. A scan sent with draft=1 is read and its
 * photo stored, but nothing is added to the books: the phone adds the expense
 * on Save. Before 2026-12-19 every scan was an expense at once, so a cancelled
 * one stayed and a retake added a second. Phone builds from before then send
 * no draft field and still get the saved row. Synthetic receipt only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { inserts, uploads, extract } = vi.hoisted(() => ({
  inserts: [] as Record<string, unknown>[],
  uploads: [] as string[],
  extract: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    auth: { getUser: async () => ({ data: { user: { id: "user-1" } }, error: null }) },
    storage: { from: () => ({ upload: async (path: string) => { uploads.push(path); return { error: null }; } }) },
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        inserts.push(row);
        return { select: () => ({ single: async () => ({ data: { id: "r-1", ...row }, error: null }) }) };
      },
    }),
  }),
}));
vi.mock("@/lib/require-pro", () => ({ requirePro: async () => ({ allowed: true }) }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: async () => ({ allowed: true, remaining: 19, resetAt: new Date(0) }),
  rateLimitHeaders: () => ({}),
}));
vi.mock("@/lib/receipts/extract", () => ({ extractReceiptData: extract }));

import { POST } from "@/app/api/mobile/receipts/scan/route";

const scan = (fields: Record<string, string>) => {
  const body = new FormData();
  body.append("file", new File([new Uint8Array([1, 2, 3])], "receipt.jpg", { type: "image/jpeg" }));
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return POST(new Request("http://localhost/api/mobile/receipts/scan", {
    method: "POST", headers: { Authorization: "Bearer test-token" }, body,
  }) as unknown as import("next/server").NextRequest);
};

beforeEach(() => {
  inserts.length = 0;
  uploads.length = 0;
  extract.mockReset();
  extract.mockResolvedValue({
    vendor: "Irving", expense_date: "2026-12-19", total_amount: 64.4, tax_amount: 8.4, subtotal: 56,
    currency: "CAD", suggested_category: "not_a_category", confidence: 0.9,
  });
});

describe("POST /api/mobile/receipts/scan", () => {
  it("draft=1 sends back what it read and adds no expense", async () => {
    const res = await scan({ draft: "1" });
    expect(res.status).toBe(200);
    const { ok, receipt } = await res.json();
    expect(ok).toBe(true);
    expect(receipt).toMatchObject({ vendor: "Irving", total_amount: 64.4, category_key: null, ocr_confidence: 0.9, receipt_path: uploads[0] });
    expect(receipt.id).toBeUndefined();
    expect(uploads[0]).toMatch(/^user-1\/.+\.jpg$/);
    expect(inserts).toEqual([]);
  });

  it("an unreadable draft still comes back, with its photo and empty fields", async () => {
    extract.mockRejectedValue(new Error("unreadable"));
    const { ok, receipt } = await (await scan({ draft: "1" })).json();
    expect(ok).toBe(true);
    expect(receipt).toMatchObject({ vendor: null, total_amount: null, ocr_confidence: 0, receipt_path: uploads[0] });
    expect(inserts).toEqual([]);
  });

  it("without draft (an older phone build) it saves the expense as before", async () => {
    const { receipt } = await (await scan({})).json();
    expect(receipt.id).toBe("r-1");
    expect(inserts).toMatchObject([{ user_id: "user-1", vendor: "Irving", receipt_path: uploads[0] }]);
  });
});
