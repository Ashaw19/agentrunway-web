import { describe, it, expect, vi, afterEach } from "vitest";
import {
  toE164,
  smsLink,
  buildAlertEvent,
  createAlert,
  deleteAlert,
  ALERT_CATEGORY,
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
    expect(ev.reminderMinutesBeforeStart).toBe(5);
    expect(ev.showAs).toBe("busy");
  });
  it("is private, so a shared calendar shows only busy", () => {
    expect(ev.sensitivity).toBe("private");
    expect(buildAlertEvent({ at: new Date("2026-12-14T13:00:00Z"), title: "t", what: "w" }).sensitivity).toBe("private");
  });
  it("is labelled Agent Runway", () => {
    expect(ALERT_CATEGORY).toBe("Agent Runway");
    expect(ev.categories).toEqual(["Agent Runway"]);
  });
  it("starts 5 minutes after the alert time, so the reminder fires at it, and lasts 15 minutes", () => {
    // at = 13:00Z = 09:00 Atlantic (AST, UTC-4 in December)
    expect(ev.start.dateTime).toBe("2026-12-14T09:05:00");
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

describe("buildAlertEvent transactionId", () => {
  it("includes transactionId when given, so Graph can drop a repeated POST", () => {
    const ev = buildAlertEvent({ at: new Date("2026-12-14T13:00:00Z"), title: "t", what: "w", transactionId: "alert-row-1" });
    expect(ev.transactionId).toBe("alert-row-1");
  });
  it("leaves it out when not given", () => {
    const ev = buildAlertEvent({ at: new Date("2026-12-14T13:00:00Z"), title: "t", what: "w" });
    expect("transactionId" in ev).toBe(false);
  });
});

describe("createAlert", () => {
  it("sends the transactionId in the POST body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "e1" }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    await createAlert("tok", { at: new Date("2026-12-14T13:00:00Z"), title: "t", what: "w", transactionId: "alert-row-1" });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).transactionId).toBe("alert-row-1");
  });
  it("puts the alert on the main calendar", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "e1" }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const ev = await createAlert("tok", { at: new Date("2026-12-14T13:00:00Z"), title: "t", what: "w" });
    expect(ev.id).toBe("e1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://graph.microsoft.com/v1.0/me/events");
    expect(fetchMock.mock.calls[0][1].method).toBe("POST");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).categories).toEqual(["Agent Runway"]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).sensitivity).toBe("private");
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
  it("throws with Graph's status on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("nope", { status: 403 })));
    await expect(createAlert("tok", { at: new Date(), title: "t", what: "w" })).rejects.toThrow("403");
  });
});

describe("deleteAlert", () => {
  it("deletes from the main calendar and treats 404 as done", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    await deleteAlert("tok", "e1");
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://graph.microsoft.com/v1.0/me/events/e1");
    expect(fetchMock.mock.calls[0][1].method).toBe("DELETE");
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
});
