/**
 * POST /api/chat/approve from both apps. The phone sends a Bearer token and
 * no cookie, so the route finds the user with getRequestUser. A tool that
 * throws may have saved part of its change: the answer never says "try again".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ auth: vi.fn(), execute: vi.fn(), tools: vi.fn() }));
vi.mock("@/lib/supabase/request-user", () => ({ getRequestUser: h.auth }));
vi.mock("@/lib/require-pro", () => ({ requirePro: async () => ({ allowed: true }) }));
vi.mock("@/lib/ai/write-ledger", () => ({ ledgerFetch: "ledger-fetch", withWriteLedger: (t: unknown) => t }));
vi.mock("@/lib/logger", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/ai/tools", () => ({
  NEEDS_APPROVAL_TOOLS: new Set(["createClient"]),
  createAgentTools: (...a: unknown[]) => { h.tools(...a); return { createClient: { execute: h.execute } }; },
}));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/chat/approve/route";

const post = (body: unknown) =>
  POST(new NextRequest("https://agentrunway.ca/api/chat/approve", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer phone-token" },
    body: JSON.stringify(body),
  }));
const call = { toolName: "createClient", args: { name: "Sam Lee" }, toolCallId: "t1" };

beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ user: { id: "u1" }, supabase: "token-client" });
  h.execute.mockResolvedValue("✓ Client added.");
});

describe("POST /api/chat/approve", () => {
  it("runs the tool for the phone's signed-in user, on the recorded client", async () => {
    const res = await post(call);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "✓ Client added." });
    expect(h.auth).toHaveBeenCalledWith(expect.anything(), { fetch: "ledger-fetch" });
    expect(h.tools).toHaveBeenCalledWith("token-client", "u1");
    expect(h.execute).toHaveBeenCalledWith(call.args, expect.objectContaining({ toolCallId: "t1" }));
  });

  it("every 4xx comes before the tool runs (the phone lets those be tapped again)", async () => {
    expect((await post({ ...call, toolName: "searchClients" })).status).toBe(403);
    expect((await post({ ...call, args: null })).status).toBe(400);
    h.auth.mockResolvedValue(null);
    expect((await post(call)).status).toBe(401);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it("a tool that throws is unclear, not a clean failure", async () => {
    h.execute.mockRejectedValue(new Error("boom"));
    const res = await post(call);
    expect(res.status).toBe(500);
    const { error } = await res.json();
    expect(error).toMatch(/may or may not be saved/);
    expect(error).not.toMatch(/try again/i);
  });
});
