/**
 * Flight Crew changes confirmed on the phone (lib/flight-crew/approvals.ts,
 * stream.ts, stores/chat-store.ts). A change runs once: an unclear answer is
 * never offered again, and neither is a card the app closed on. Synthetic data.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { approvalWireText, changeWasMade, confirmApproval, resultText, type Approval } from "../flight-crew/approvals";
import { completeUpTo, parseDataStreamChunk } from "../flight-crew/stream";

const saved = vi.hoisted(() => new Map<string, string>());
vi.mock("../mmkv", () => ({
  storage: { getString: (k: string) => saved.get(k), set: (k: string, v: string) => { saved.set(k, v); }, delete: (k: string) => { saved.delete(k); } },
}));

vi.mock("../flight-crew/personas", () => ({ DEFAULT_PERSONA: "captain" }));

const request = { toolCallId: "t1", toolName: "createContactTask", args: { title: "Call Sam", shownFingerprint: "f9" }, description: "Add a to-do: Call Sam" };
const card = (over: Partial<Approval> = {}): Approval => ({ ...request, status: "waiting", ...over });
const answer = (status: number, body: unknown) => vi.fn(async () => ({ status, ok: status < 300, json: async () => body })) as unknown as typeof fetch;
const token = async () => "tok-1";

describe("confirmApproval", () => {
  it("sends the same call back, args untouched", async () => {
    const fetchFn = answer(200, { result: "✓ To-do added." });
    await expect(confirmApproval(request, { getToken: token, fetchFn })).resolves.toEqual({ status: "done", result: "✓ To-do added." });
    const [url, init] = vi.mocked(fetchFn).mock.calls[0];
    expect(String(url)).toMatch(/\/api\/chat\/approve$/);
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok-1");
    expect(JSON.parse(String(init?.body))).toEqual({ toolName: request.toolName, args: request.args, toolCallId: "t1" });
  });

  it("no answer, a server error or an unreadable one is unsure, never repeatable", async () => {
    const lost = vi.fn(async () => { throw new Error("network"); }) as unknown as typeof fetch;
    for (const fetchFn of [lost, answer(500, { error: "x" }), answer(504, null), answer(200, null), answer(200, { result: "Something went wrong while trying to add it, and it may still have been saved. Do not repeat it yet." })]) {
      await expect(confirmApproval(request, { getToken: token, fetchFn })).resolves.toEqual({ status: "unsure" });
    }
  });

  it("turned down before it ran: the card can be tapped again", async () => {
    for (const status of [400, 401, 403, 429]) {
      await expect(confirmApproval(request, { getToken: token, fetchFn: answer(status, {}) })).resolves.toMatchObject({ status: "waiting" });
    }
    const fetchFn = answer(200, {});
    await expect(confirmApproval(request, { getToken: async () => null, fetchFn })).resolves.toMatchObject({ status: "waiting" });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("what the card and the next turn say", () => {
  it("only a ticked answer counts as made", () => {
    expect(changeWasMade(card({ status: "done", result: "✓ Added." }))).toBe(true);
    expect(changeWasMade(card({ status: "done", result: "No client matches." }))).toBe(false);
  });

  it("drops website links and ticks from the answer", () => {
    expect(resultText("✓ Saved. See it in **CRM** (/crm).")).toBe("Saved. See it in CRM.");
  });

  it("tells Flight Crew what ran, what didn't and what is unknown", () => {
    expect(approvalWireText(card({ status: "done", result: "✓ Added." }))).toMatch(/^\[Flight Crew called createContactTask \(user approved\)\. Args: .*Result: ✓ Added\.\]/);
    expect(approvalWireText(card({ status: "cancelled" }))).toContain("no action taken");
    expect(approvalWireText(card({ status: "waiting" }))).toContain("no action taken");
    expect(approvalWireText(card({ status: "unsure" }))).toContain("may or may not have been saved");
  });
});

describe("the stream", () => {
  const b = (id: string) => `b:${JSON.stringify({ ...request, toolCallId: id })}\n`;

  it("keeps every change in one reply", () => {
    expect(parseDataStreamChunk(`0:"Two changes."\n${b("t1")}${b("t2")}`).approvals.map((a) => a.toolCallId)).toEqual(["t1", "t2"]);
  });

  it("a line cut by the network is read once, whole", () => {
    const body = `0:"Hi "\n${b("t1")}0:"there"`;
    for (let cut = 1; cut < body.length; cut++) {
      let consumed = 0, text = "";
      const ids: string[] = [];
      for (const [part, done] of [[body.slice(0, cut), false], [body, false], [body, true]] as const) {
        const end = completeUpTo(part, consumed, done);
        const parsed = parseDataStreamChunk(part.slice(consumed, end));
        consumed = end;
        text += parsed.text;
        ids.push(...parsed.approvals.map((a) => a.toolCallId));
      }
      expect([text, ids]).toEqual(["Hi there", ["t1"]]);
    }
  });
});

describe("a card is answered once", () => {
  beforeEach(() => { saved.clear(); vi.resetModules(); });

  it("a second tap changes nothing", async () => {
    const { useChatStore } = await import("../../stores/chat-store");
    useChatStore.getState().appendMessage({ id: "m1", role: "assistant", content: "Ok", createdAt: 1, approvals: [card()] });
    const { moveApproval } = useChatStore.getState();
    expect(moveApproval("m1", "t1", "waiting", { status: "running" })).toBe(true);
    expect(moveApproval("m1", "t1", "waiting", { status: "running" })).toBe(false);
    expect(moveApproval("m1", "t1", "waiting", { status: "cancelled" })).toBe(false);
  });

  it("one caught mid-request when the app closed comes back as unsure", async () => {
    saved.set("flight_crew_messages_v1", JSON.stringify([
      { id: "m1", role: "assistant", content: "Ok", createdAt: 1, approvals: [card({ status: "running" }), card({ toolCallId: "t2" })] },
      { id: "m2", role: "assistant", content: "Older build", createdAt: 2 },
    ]));
    const { useChatStore } = await import("../../stores/chat-store");
    expect(useChatStore.getState().messages[0].approvals?.map((a) => a.status)).toEqual(["unsure", "waiting"]);
  });
});
