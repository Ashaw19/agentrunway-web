/**
 * Opening a queued email from Flight Control (lib/open-queued-email.ts).
 * Agent Runway never sends it: the consent check comes first and fails
 * closed, the draft opens in Outlook (or the phone's mail app), and the row
 * is marked sent only on the agent's own yes. Every row is synthetic.
 */
import { describe, expect, it, vi } from "vitest";
import { emailDraftUrls, openQueuedEmail, type OpenQueuedEmailDeps, type QueuedEmail } from "../open-queued-email";

const item = (over: Partial<QueuedEmail> = {}): QueuedEmail => ({
  id: "q1",
  final_subject: null,
  ai_subject: "Checking in",
  final_body: null,
  ai_body: "Hi Sam,\n\nHow's the house? Q&A below.",
  clients: { name: "Sam Lee", email: "sam@example.com", phone: null },
  ...over,
});
const answer = (status: number, body: unknown) => ({ status, ok: status < 300, json: async () => body });

function deps(over: Partial<OpenQueuedEmailDeps> = {}) {
  const stop = vi.fn();
  return {
    stop,
    getToken: vi.fn(async (): Promise<string | null> => "tok-1"),
    fetchFn: vi.fn(async () => answer(200, { ok: true })) as unknown as typeof fetch,
    openUrl: vi.fn(async (_url: string): Promise<unknown> => true),
    watchReturn: vi.fn(() => ({ back: Promise.resolve(), stop })),
    markSent: vi.fn(async (_id: string) => true),
    alert: vi.fn((_t: string, _m: string) => {}),
    ask: vi.fn(async () => true),
    dropFromQueue: vi.fn((_id: string) => {}),
    ...over,
  };
}

describe("the consent check comes first (CASL, fails closed)", () => {
  it("asks about the email channel", async () => {
    const d = deps();
    await openQueuedEmail(item(), d);
    const [, init] = vi.mocked(d.fetchFn).mock.calls[0];
    expect(JSON.parse(String(init?.body))).toEqual({ outreach_id: "q1", channel: "email" });
  });

  it("a refusal opens nothing and takes the draft off the list", async () => {
    const d = deps({ fetchFn: vi.fn(async () => answer(403, { code: "NO_CONSENT", error: "Sam unsubscribed." })) as unknown as typeof fetch });
    await expect(openQueuedEmail(item(), d)).resolves.toBe("refused");
    expect(d.openUrl).not.toHaveBeenCalled();
    expect(d.dropFromQueue).toHaveBeenCalledWith("q1");
    expect(d.alert).toHaveBeenCalledWith("Call instead", "Sam unsubscribed.");
  });

  it("no token, no network or a server error opens nothing and keeps the draft", async () => {
    for (const over of [
      { getToken: vi.fn(async () => null) },
      { fetchFn: vi.fn(async () => { throw new Error("offline"); }) as unknown as typeof fetch },
      { fetchFn: vi.fn(async () => answer(503, {})) as unknown as typeof fetch },
    ]) {
      const d = deps(over);
      await expect(openQueuedEmail(item(), d)).resolves.toBe("refused");
      expect(d.openUrl).not.toHaveBeenCalled();
      expect(d.dropFromQueue).not.toHaveBeenCalled();
    }
  });

  it("no address: says so and asks nobody", async () => {
    const d = deps();
    await expect(openQueuedEmail(item({ clients: { name: "Sam Lee", email: " ", phone: null } }), d)).resolves.toBe("failed");
    expect(d.fetchFn).not.toHaveBeenCalled();
  });
});

describe("opening the draft", () => {
  it("fills in Outlook, with the edited wording when there is any", async () => {
    const d = deps();
    await openQueuedEmail(item({ final_subject: "Hello", final_body: "Edited" }), d);
    expect(d.openUrl).toHaveBeenCalledTimes(1);
    expect(d.openUrl).toHaveBeenCalledWith("ms-outlook://compose?to=sam%40example.com&subject=Hello&body=Edited");
  });

  it("without Outlook, opens the phone's mail app", async () => {
    const openUrl = vi.fn(async (url: string) => { if (url.startsWith("ms-outlook")) throw new Error("no app"); return true; });
    const d = deps({ openUrl });
    await expect(openQueuedEmail(item(), d)).resolves.toBe("sent");
    expect(openUrl.mock.calls[1][0]).toMatch(/^mailto:sam@example\.com\?subject=Checking%20in&body=/);
  });

  it("a subject or body can't add a field to the link", () => {
    for (const url of emailDraftUrls("sam@example.com", "A&bcc=x@example.com", "Q&A?\nyes")) {
      expect(url).not.toContain("&bcc=");
      expect(url).toContain("body=Q%26A%3F%0Ayes");
    }
  });

  it("with no mail app at all, says so, stops waiting and keeps the draft", async () => {
    const d = deps({ openUrl: vi.fn(async () => { throw new Error("no app"); }) });
    await expect(openQueuedEmail(item(), d)).resolves.toBe("failed");
    expect(d.stop).toHaveBeenCalled();
    expect(d.ask).not.toHaveBeenCalled();
    expect(d.markSent).not.toHaveBeenCalled();
  });
});

describe("marked sent only on the agent's yes", () => {
  it("asks after they come back, not before", async () => {
    let back!: () => void;
    const d = deps({ watchReturn: () => ({ back: new Promise<void>((r) => { back = r; }), stop: vi.fn() }) });
    const run = openQueuedEmail(item(), d);
    await vi.waitFor(() => expect(d.openUrl).toHaveBeenCalled());
    expect(d.ask).not.toHaveBeenCalled();
    back();
    await expect(run).resolves.toBe("sent");
    expect(d.markSent).toHaveBeenCalledWith("q1");
  });

  it("a no keeps the draft", async () => {
    const d = deps({ ask: vi.fn(async () => false) });
    await expect(openQueuedEmail(item(), d)).resolves.toBe("not_sent");
    expect(d.markSent).not.toHaveBeenCalled();
  });

  it("says so when the row couldn't be updated", async () => {
    const d = deps({ markSent: vi.fn(async () => false) });
    await openQueuedEmail(item(), d);
    expect(d.alert).toHaveBeenCalledWith("Still on Your List", expect.stringContaining("Sam Lee"));
  });
});
