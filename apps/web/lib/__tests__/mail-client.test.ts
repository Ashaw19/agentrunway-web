import { describe, it, expect, vi, afterEach } from "vitest";
import { deltaPage, listAttachments, toStoredMessage, type GraphMessage } from "@/lib/microsoft/mail-client";

function mockFetch(body: unknown, status = 200) {
  const fn = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe("deltaPage", () => {
  it("first call hits the inbox delta URL with filter and Prefer header", async () => {
    const f = mockFetch({ value: [], "@odata.deltaLink": "https://graph/d1" });
    const out = await deltaPage("tok", { folder: "inbox", since: new Date("2026-12-10T12:00:00.000Z") });
    const [url, init] = f.mock.calls[0];
    const decoded = decodeURIComponent(String(url));
    expect(decoded).toContain("/mailFolders/inbox/messages/delta");
    expect(decoded).toMatch(/\$filter=receivedDateTime ge 2026-12-10T12:00:00(\.000)?Z/);
    expect(decoded).toContain("$select=id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,hasAttachments,body");
    expect(init.headers.Prefer).toBe('outlook.body-content-type="text", odata.maxpagesize=50, IdType="ImmutableId"');
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(out.deltaLink).toBe("https://graph/d1");
    expect(out.nextLink).toBeUndefined();
  });

  it("uses sentitems for the sent folder", async () => {
    const f = mockFetch({ value: [] });
    await deltaPage("tok", { folder: "sent", since: new Date() });
    expect(String(f.mock.calls[0][0])).toContain("/mailFolders/sentitems/messages/delta");
  });

  it("returns nextLink and drops removed items", async () => {
    mockFetch({
      value: [{ id: "a", receivedDateTime: "2026-12-10T00:00:00Z" }, { id: "b", "@removed": { reason: "deleted" } }],
      "@odata.nextLink": "https://graph/n2",
    });
    const out = await deltaPage("tok", { folder: "inbox", since: new Date() });
    expect(out.messages.map((m) => m.id)).toEqual(["a"]);
    expect(out.nextLink).toBe("https://graph/n2");
  });

  it("GETs a given deltaLink as is", async () => {
    const f = mockFetch({ value: [] });
    await deltaPage("tok", { folder: "inbox", deltaLink: "https://graph/saved" });
    expect(f.mock.calls[0][0]).toBe("https://graph/saved");
    expect(f.mock.calls[0][1].method ?? "GET").toBe("GET");
  });

  it("throws with status on a 401", async () => {
    mockFetch({ error: "nope" }, 401);
    await expect(deltaPage("tok", { folder: "inbox", since: new Date() })).rejects.toMatchObject({ status: 401 });
  });
});

describe("listAttachments", () => {
  it("selects the metadata fields", async () => {
    const f = mockFetch({ value: [{ id: "x", name: "a.pdf", contentType: "application/pdf", size: 10, isInline: false }] });
    const out = await listAttachments("tok", "msg/1");
    expect(String(f.mock.calls[0][0])).toContain("/me/messages/msg%2F1/attachments?$select=id,name,contentType,size,isInline");
    expect(out).toHaveLength(1);
  });
  it("asks for immutable ids, like the delta call", async () => {
    const f = mockFetch({ value: [] });
    await listAttachments("tok", "m1");
    expect(f.mock.calls[0][1].headers.Prefer).toBe('IdType="ImmutableId"');
  });
});

describe("deltaPage on a saved link", () => {
  it("still sends the immutable-id Prefer header", async () => {
    const f = mockFetch({ value: [] });
    await deltaPage("tok", { folder: "inbox", deltaLink: "https://graph/saved" });
    expect(f.mock.calls[0][1].headers.Prefer).toContain('IdType="ImmutableId"');
  });
});

describe("toStoredMessage", () => {
  const base: GraphMessage = {
    id: "g1",
    conversationId: "c1",
    subject: "Hello",
    from: { emailAddress: { address: "Pat@Example.com", name: "Pat" } },
    toRecipients: [{ emailAddress: { address: "Me@Example.com" } }, { emailAddress: {} }],
    ccRecipients: [{ emailAddress: { address: "CC@Example.com" } }],
    receivedDateTime: "2026-12-10T10:00:00Z",
    hasAttachments: true,
    body: { contentType: "text", content: "x".repeat(25000) },
  };
  it("lower-cases addresses and trims the body", () => {
    const s = toStoredMessage(base, "inbox");
    expect(s.from_address).toBe("pat@example.com");
    expect(s.from_name).toBe("Pat");
    expect(s.to_addresses).toEqual(["me@example.com"]);
    expect(s.cc_addresses).toEqual(["cc@example.com"]);
    expect(s.body_text).toHaveLength(20000);
    expect(s.graph_id).toBe("g1");
    expect(s.conversation_id).toBe("c1");
    expect(s.received_at).toBe("2026-12-10T10:00:00Z");
    expect(s.has_attachments).toBe(true);
  });
  it("strips NUL and other control characters but keeps tab and newlines", () => {
    const s = toStoredMessage(
      { ...base, subject: "Off\u0000er", from: { emailAddress: { address: "a@example.test", name: "P\u0007at" } }, body: { contentType: "text", content: "a\u0000b\tc\r\nd\u001Fe" } },
      "inbox",
    );
    expect(s.subject).toBe("Offer");
    expect(s.from_name).toBe("Pat");
    expect(s.body_text).toBe("ab\tc\r\nde");
  });
  it("never splits a surrogate pair when trimming the body", () => {
    // 19999 plain characters, then an emoji (two UTF-16 units) across the cut.
    const content = "x".repeat(19999) + "\u{1F600}" + "tail";
    const s = toStoredMessage({ ...base, body: { contentType: "text", content } }, "inbox");
    const last = s.body_text!.charCodeAt(s.body_text!.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    expect(s.body_text!.length).toBeLessThanOrEqual(20000);
    expect(s.body_text).toBe("x".repeat(19999));
  });
  it("handles missing fields", () => {
    const s = toStoredMessage({ id: "g2", receivedDateTime: "2026-12-10T10:00:00Z" }, "sent");
    expect(s).toMatchObject({ from_address: null, from_name: null, to_addresses: [], cc_addresses: [], subject: null, body_text: null, has_attachments: false, folder: "sent" });
  });
});
