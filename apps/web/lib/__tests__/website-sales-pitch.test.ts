/**
 * Website form messages that sell to the agent (2027-01-02). A web designer's
 * pitch became a client with a "Contact" reminder. A clear pitch now adds
 * nobody; anything else, and any failure of the check, still comes in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase } from "@/lib/ai/__tests__/helpers/fake-supabase";
import { generateInboundKey } from "@/lib/inbound/keys";

const { state, generateObjectMock } = vi.hoisted(() => ({
  state: { client: null as unknown }, generateObjectMock: vi.fn(),
}));
vi.mock("ai", async (orig) => ({ ...(await orig<typeof import("ai")>()), generateObject: generateObjectMock }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => state.client }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: async () => ({ allowed: true, remaining: 10, resetAt: 0, limit: 10 }),
}));

import { POST } from "@/app/api/inbound/website/route";

const USER = "user-1";
const PITCH = "I build websites and found a small error on yours. Reply Preview for a free new design.";

async function send(over: Record<string, unknown> = {}, clients: Record<string, unknown>[] = []) {
  const { key, hash } = generateInboundKey();
  const { client, writes } = fakeSupabase({
    inbound_keys: [{ id: "k1", user_id: USER, key_hash: hash, revoked_at: null }],
    inbound_events: [], clients, contact_tasks: [], contact_activities: [],
    client_email_consents: [], outreach_queue: [],
  });
  state.client = client;
  const res = await POST(new Request("http://localhost/api/inbound/website", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "lead", event_id: "evt-pitch-0001", source: "contact", topic: "general", message: PITCH,
      contact: { name: "Pat Example", email: "pat@porterhome.ca", phone: "506-555-0100" }, ...over,
    }),
  }));
  const added = (table: string) => writes.filter((w) => w.table === table && w.op === "insert").map((w) => w.payload as Record<string, unknown>);
  return { res, body: await res.json(), added };
}

describe("POST /api/inbound/website: sales pitches", () => {
  beforeEach(() => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test");
    vi.spyOn(console, "log").mockImplementation(() => {});
    generateObjectMock.mockReset();
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("adds nobody for a clear pitch, and records the event", async () => {
    generateObjectMock.mockResolvedValue({ object: { kind: "sales_pitch" } });
    const { res, body, added } = await send();
    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, outcome: "sales_pitch", checklist: false });
    for (const t of ["clients", "contact_tasks", "contact_activities"]) expect(added(t)).toEqual([]);
    expect(added("inbound_events")).toEqual([expect.objectContaining({ outcome: "sales_pitch", client_id: null })]);
  });

  it.each(["home_inquiry", "unsure"])("adds them when the answer is %s", async (kind) => {
    generateObjectMock.mockResolvedValue({ object: { kind } });
    const { body, added } = await send();
    expect(body.outcome).toBe("created");
    expect(added("clients")).toHaveLength(1);
    expect(added("contact_tasks")).toHaveLength(1);
  });

  it("adds them when the check fails or there is no AI key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    generateObjectMock.mockRejectedValue(new Error(PITCH));
    expect((await send()).body.outcome).toBe("created");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("websites");

    generateObjectMock.mockClear();
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect((await send()).body.outcome).toBe("created");
    expect(generateObjectMock).not.toHaveBeenCalled();
  });

  it("never checks someone already on file, or a sign-up with no message", async () => {
    const onFile = {
      id: "c1", user_id: USER, name: "Pat Example", email: "pat@porterhome.ca", secondary_email: null, phone: null,
      secondary_phone: null, tags: [], archived_at: null, updated_at: "2026-10-01T12:00:00Z",
    };
    expect((await send({}, [onFile])).body.outcome).toBe("matched");
    expect((await send({ source: "alerts", message: undefined })).body.outcome).toBe("created");
    expect(generateObjectMock).not.toHaveBeenCalled();
  });

  it("sends the words only: no name, email or phone", async () => {
    generateObjectMock.mockResolvedValue({ object: { kind: "unsure" } });
    await send();
    const { system, prompt } = generateObjectMock.mock.calls[0][0] as { system: string; prompt: string };
    expect(prompt).toContain(PITCH);
    for (const s of ["Pat", "porterhome", "555-0100"]) expect(system + prompt).not.toContain(s);
  });
});
