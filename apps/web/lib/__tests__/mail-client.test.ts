import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { createReplyDraft, findDraftInConversation, deltaPage, listAttachments, searchMessages, getAttachmentBytes, toStoredMessage, type GraphMessage } from "@/lib/microsoft/mail-client";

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

describe("searchMessages", () => {
  const msg = (id: string) => ({ id, receivedDateTime: "2026-12-01T10:00:00Z", parentFolderId: "f1" });

  it("builds the search URL, quotes the query and sends the headers", async () => {
    const f = mockFetch({ value: [msg("a")] });
    const out = await searchMessages("tok", "12 Test Lane");
    const [url, init] = f.mock.calls[0];
    const decoded = decodeURIComponent(String(url));
    expect(decoded).toContain("/me/messages?");
    expect(decoded).toContain('$search="12 Test Lane"');
    expect(decoded).toContain("$select=id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,hasAttachments,body,parentFolderId");
    expect(decoded).toContain("$top=50");
    expect(decoded).not.toContain("$orderby");
    expect(init.headers.Prefer).toBe('outlook.body-content-type="text", IdType="ImmutableId"');
    expect(init.headers.ConsistencyLevel).toBe("eventual");
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(out).toHaveLength(1);
  });

  it("removes double quotes from inside the query", async () => {
    const f = mockFetch({ value: [] });
    await searchMessages("tok", 'the "Test" house');
    expect(decodeURIComponent(String(f.mock.calls[0][0]))).toContain('$search="the Test house"');
  });

  it("follows nextLink and stops at maxResults", async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ value: [msg("1"), msg("2")], "@odata.nextLink": "https://graph/p2" }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ value: [msg("3"), msg("4")], "@odata.nextLink": "https://graph/p3" }) });
    vi.stubGlobal("fetch", f);
    const out = await searchMessages("tok", "x", { maxResults: 3 });
    expect(out.map((m) => m.id)).toEqual(["1", "2", "3"]);
    expect(f).toHaveBeenCalledTimes(2);
    expect(String(f.mock.calls[1][0])).toBe("https://graph/p2");
    expect(f.mock.calls[1][1].headers.ConsistencyLevel).toBe("eventual");
  });

  it("throws with status on a failure", async () => {
    mockFetch({ error: "nope" }, 403);
    await expect(searchMessages("tok", "x")).rejects.toMatchObject({ status: 403 });
  });
});

describe("getAttachmentBytes", () => {
  function bytesFetch(opts: { status?: number; headers?: Record<string, string>; bytes?: Uint8Array }) {
    const status = opts.status ?? 200;
    const arrayBuffer = vi.fn().mockResolvedValue((opts.bytes ?? new Uint8Array([1, 2, 3])).buffer);
    const fn = vi.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k: string) => opts.headers?.[k.toLowerCase()] ?? null },
      arrayBuffer,
      text: async () => "err",
    });
    vi.stubGlobal("fetch", fn);
    return { fn, arrayBuffer };
  }

  it("fetches the $value URL with the immutable-id header and returns bytes and type", async () => {
    const { fn } = bytesFetch({ headers: { "content-type": "application/pdf", "content-length": "3" } });
    const out = await getAttachmentBytes("tok", "m/1", "a/1");
    const [url, init] = fn.mock.calls[0];
    expect(String(url)).toBe("https://graph.microsoft.com/v1.0/me/messages/m%2F1/attachments/a%2F1/$value");
    expect(init.headers.Prefer).toBe('IdType="ImmutableId"');
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(Array.from(out.bytes)).toEqual([1, 2, 3]);
    expect(out.contentType).toBe("application/pdf");
  });

  it("returns a null content type when the header is missing", async () => {
    bytesFetch({});
    expect((await getAttachmentBytes("tok", "m", "a")).contentType).toBeNull();
  });

  it("refuses over 50 MB by content-length without reading the body", async () => {
    const { arrayBuffer } = bytesFetch({ headers: { "content-length": String(50 * 1024 * 1024 + 1) } });
    await expect(getAttachmentBytes("tok", "m", "a")).rejects.toThrow(/too large/i);
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("refuses when the buffer is over 50 MB even without a content-length", async () => {
    bytesFetch({ bytes: new Uint8Array(50 * 1024 * 1024 + 1) });
    await expect(getAttachmentBytes("tok", "m", "a")).rejects.toThrow(/too large/i);
  });

  it("throws with status on a 404", async () => {
    bytesFetch({ status: 404 });
    await expect(getAttachmentBytes("tok", "m", "a")).rejects.toMatchObject({ status: 404 });
  });
});

describe("createReplyDraft", () => {
  it("POSTs createReply with a comment body and a timeout, and returns id + webLink", async () => {
    const f = mockFetch({ id: "d1", webLink: "https://outlook/d1" });
    const out = await createReplyDraft("tok", "m/1", "Thanks, Friday works.");
    const [url, init] = f.mock.calls[0];
    expect(String(url)).toBe("https://graph.microsoft.com/v1.0/me/messages/m%2F1/createReply");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({ comment: "Thanks, Friday works." });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(out).toEqual({ id: "d1", webLink: "https://outlook/d1" });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("returns a null webLink when Graph omits it", async () => {
    mockFetch({ id: "d2" });
    expect(await createReplyDraft("tok", "m", "x")).toEqual({ id: "d2", webLink: null });
  });

  it("throws with status and no response body text on a 403", async () => {
    mockFetch({ error: { message: "secret email content" } }, 403);
    const err = await createReplyDraft("tok", "m", "x").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(403);
    expect(err.message).toBe("Outlook draft create failed: 403");
    expect(err.message).not.toContain("secret");
  });
});

describe("findDraftInConversation", () => {
  it("GETs the drafts folder with an escaped, encoded filter", async () => {
    const f = mockFetch({ value: [{ id: "d9", webLink: "https://outlook/d9" }] });
    const out = await findDraftInConversation("tok", "conv'1&x");
    const [url, init] = f.mock.calls[0];
    expect(init.method).toBe("GET");
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(String(url)).not.toMatch(/ /);
    const u = new URL(String(url));
    expect(u.pathname).toBe("/v1.0/me/mailFolders/drafts/messages");
    expect(u.searchParams.get("$filter")).toBe("conversationId eq 'conv''1&x'");
    expect(u.searchParams.get("$select")).toBe("id,webLink");
    expect(u.searchParams.get("$top")).toBe("1");
    expect(out).toEqual({ id: "d9", webLink: "https://outlook/d9" });
  });

  it("returns null for an empty list and null webLink when missing", async () => {
    mockFetch({ value: [] });
    expect(await findDraftInConversation("tok", "c")).toBeNull();
    mockFetch({ value: [{ id: "d" }] });
    expect(await findDraftInConversation("tok", "c")).toEqual({ id: "d", webLink: null });
  });

  it("throws a status error without body text", async () => {
    mockFetch({ error: "secret" }, 500);
    const err = await findDraftInConversation("tok", "c").catch((e) => e);
    expect(err.status).toBe(500);
    expect(err.message).toBe("Outlook draft lookup failed: 500");
  });
});

describe("mail-client never sends", () => {
  it("has no send, sendMail, reply, replyAll or forward endpoint in its code", () => {
    const src = readFileSync(new URL("../microsoft/mail-client.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(src).not.toContain("/send");
    expect(src).not.toContain("sendMail");
    expect(src).not.toMatch(/\/(reply|replyAll|forward)\b/);
  });
});
