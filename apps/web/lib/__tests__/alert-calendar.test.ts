import { describe, it, expect, vi, afterEach } from "vitest";
import {
  toE164,
  smsLink,
  buildAlertEvent,
  ensureAlertCalendar,
} from "@/lib/microsoft/alert-calendar";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("toE164", () => {
  it("normalizes North American formats", () => {
    expect(toE164("(506) 650-0123")).toBe("+15066500123");
    expect(toE164("506.650.0123")).toBe("+15066500123");
    expect(toE164("+1 506 650 0123")).toBe("+15066500123");
    expect(toE164("15066500123")).toBe("+15066500123");
  });
  it("returns null for short numbers", () => {
    expect(toE164("650-0123")).toBeNull();
  });
});

describe("smsLink", () => {
  it("builds an sms link with an encoded body", () => {
    const body = "Hi Pat & family, how was the game? #1\nTalk soon 🏀";
    expect(smsLink("(506) 650-0123", body)).toBe(
      "sms:+15066500123&body=" + encodeURIComponent(body)
    );
  });
  it("returns null when the phone is not usable", () => {
    expect(smsLink("650-0123", "hi")).toBeNull();
  });
});

describe("buildAlertEvent", () => {
  const ev = buildAlertEvent({
    at: new Date("2026-12-14T13:00:00Z"),
    title: "Text Pat: how was the tournament?",
    what: "Pat's son had a tournament this weekend.",
    draftText: "Hi Pat <3",
    textTo: { name: "Pat", phone: "5066500123" },
  });
  it("sets reminder fields", () => {
    expect(ev.subject).toBe("Text Pat: how was the tournament?");
    expect(ev.isReminderOn).toBe(true);
    expect(ev.reminderMinutesBeforeStart).toBe(0);
    expect(ev.showAs).toBe("free");
  });
  it("lasts 15 minutes", () => {
    const ms =
      new Date(ev.end.dateTime + "Z").getTime() -
      new Date(ev.start.dateTime + "Z").getTime();
    expect(ms).toBe(15 * 60 * 1000);
    expect(ev.start.timeZone).toBe("Atlantic Standard Time");
  });
  it("escapes html in the body", () => {
    expect(ev.body?.contentType).toBe("html");
    const html = ev.body!.content;
    expect(html).toContain("Hi Pat &lt;3");
    expect(html).toContain("sms:+15066500123&amp;body=");
    expect(html).not.toContain("<3");
    expect(html).toContain("<blockquote>");
  });
});

describe("ensureAlertCalendar", () => {
  it("reuses an existing calendar, case-insensitive", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ value: [{ id: "c1", name: "agent runway" }] }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await ensureAlertCalendar("tok")).toBe("c1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.every((c) => (c[1]?.method ?? "GET") === "GET")).toBe(true);
  });
  it("creates the calendar when missing", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "new1", name: "Agent Runway" }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await ensureAlertCalendar("tok")).toBe("new1");
    const posts = fetchMock.mock.calls.filter((c) => c[1]?.method === "POST");
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0][1].body)).toEqual({ name: "Agent Runway" });
  });
  it("returns the known id without listing when it still exists", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ id: "known1", name: "Agent Runway" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await ensureAlertCalendar("tok", "known1")).toBe("known1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/me/calendars/known1");
  });
  it("falls back to the list when the known id is gone (404)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: [{ id: "c9", name: "Agent Runway" }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await ensureAlertCalendar("tok", "gone")).toBe("c9");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain("$top=100");
  });
  it("follows nextLink and does not create when the match is on page 2", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ value: [{ id: "a", name: "Other" }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/calendars?$skip=100" }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: [{ id: "p2", name: "Agent Runway" }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await ensureAlertCalendar("tok")).toBe("p2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain("$skip=100");
    expect(fetchMock.mock.calls.some((c) => c[1]?.method === "POST")).toBe(false);
  });
});
