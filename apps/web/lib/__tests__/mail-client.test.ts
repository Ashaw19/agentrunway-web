import { describe, it, expect, vi, afterEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

/** fetch that answers each call in turn: [body, status] pairs, or an Error to throw. */
function seqFetch(...answers: Array<[unknown, number] | Error>) {
  const fn = vi.fn();
  for (const a of answers) {
    if (a instanceof Error) fn.mockRejectedValueOnce(a);
    else {
      const [body, status] = a;
      fn.mockResolvedValueOnce({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
      });
    }
  }
  vi.stubGlobal("fetch", fn);
  return fn;
}

const IMMUTABLE = 'IdType="ImmutableId"';
const created = (body?: { contentType: string; content: string }) => ({
  id: "d/1",
  webLink: "https://outlook.example.test/d1",
  ...(body ? { body } : {}),
});

describe("createReplyDraft", () => {
  it("creates an empty reply (no comment), then PATCHes our text above the quoted original", async () => {
    const f = seqFetch(
      [created({ contentType: "html", content: "<div>On Mon, Pat wrote: Offer &amp; terms</div>" }), 201],
      [{ id: "d/1" }, 200],
    );
    const out = await createReplyDraft("tok", "m/1", "Thanks Pat <script>\nFriday works.");
    expect(f).toHaveBeenCalledTimes(2);

    const [url1, init1] = f.mock.calls[0];
    expect(String(url1)).toBe("https://graph.microsoft.com/v1.0/me/messages/m%2F1/createReply");
    expect(init1.method).toBe("POST");
    expect(init1.headers.Authorization).toBe("Bearer tok");
    expect(init1.headers["Content-Type"]).toBe("application/json");
    expect(init1.headers.Prefer).toBe(IMMUTABLE);
    expect(JSON.parse(init1.body)).toEqual({});
    expect(init1.signal).toBeInstanceOf(AbortSignal);

    const [url2, init2] = f.mock.calls[1];
    expect(String(url2)).toBe("https://graph.microsoft.com/v1.0/me/messages/d%2F1");
    expect(init2.method).toBe("PATCH");
    expect(init2.headers.Authorization).toBe("Bearer tok");
    expect(init2.headers["Content-Type"]).toBe("application/json");
    expect(init2.headers.Prefer).toBe(IMMUTABLE);
    expect(init2.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init2.body)).toEqual({
      body: {
        contentType: "html",
        content:
          "<div>Thanks Pat &lt;script&gt;<br>Friday works.</div><br>" +
          "<div>On Mon, Pat wrote: Offer &amp; terms</div>",
      },
    });

    expect(out).toEqual({ id: "d/1", webLink: "https://outlook.example.test/d1" });
  });

  it("escapes every HTML special character and turns CRLF into <br> too", async () => {
    const f = seqFetch([created({ contentType: "html", content: "" }), 201], [{}, 200]);
    await createReplyDraft("tok", "m", `A & B "quoted" 'single' <b>\r\nnext`);
    const content = JSON.parse(f.mock.calls[1][1].body).body.content as string;
    expect(content).toBe("<div>A &amp; B &quot;quoted&quot; &#39;single&#39; &lt;b&gt;<br>next</div><br>");
    expect(content).not.toContain("<b>");
  });

  it("escapes a text-type original and converts its newlines", async () => {
    const f = seqFetch(
      [created({ contentType: "text", content: "From: Pat <pat@example.test>\nOld line & more" }), 201],
      [{}, 200],
    );
    await createReplyDraft("tok", "m", "Hi");
    expect(JSON.parse(f.mock.calls[1][1].body).body).toEqual({
      contentType: "html",
      content: "<div>Hi</div><br>From: Pat &lt;pat@example.test&gt;<br>Old line &amp; more",
    });
  });

  it("works when Graph returns no body on the created draft", async () => {
    const f = seqFetch([created(), 201], [{}, 200]);
    await createReplyDraft("tok", "m", "Hi");
    expect(JSON.parse(f.mock.calls[1][1].body).body.content).toBe("<div>Hi</div><br>");
  });

  it("returns a null webLink when Graph omits it", async () => {
    seqFetch([{ id: "d2" }, 201], [{}, 200]);
    expect(await createReplyDraft("tok", "m", "x")).toEqual({ id: "d2", webLink: null });
  });

  it("a failed PATCH still returns the created draft, throws nothing and logs only the status", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seqFetch([created({ contentType: "html", content: "<p>secret original</p>" }), 201], [{ error: "secret email content" }, 500]);
    const out = await createReplyDraft("tok", "m", "Secret draft text");
    expect(out).toEqual({ id: "d/1", webLink: "https://outlook.example.test/d1" });
    expect(warn).toHaveBeenCalled();
    const logged = warn.mock.calls.flat().map(String).join(" ");
    expect(logged).toContain("500");
    expect(logged).not.toMatch(/secret|Secret/);
    warn.mockRestore();
  });

  it("a PATCH with no answer (timeout) still returns the created draft", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seqFetch([created(), 201], new Error("The operation was aborted due to timeout"));
    expect(await createReplyDraft("tok", "m", "x")).toEqual({ id: "d/1", webLink: "https://outlook.example.test/d1" });
    warn.mockRestore();
  });

  it("throws with status and no response body text on a 403, and never PATCHes", async () => {
    const f = seqFetch([{ error: { message: "secret email content" } }, 403]);
    const err = await createReplyDraft("tok", "m", "x").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(403);
    expect(err.message).toBe("Outlook draft create failed: 403");
    expect(err.message).not.toContain("secret");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("a 2xx without a draft id is an error, and nothing is PATCHed", async () => {
    const f = seqFetch([{}, 201]);
    const err = await createReplyDraft("tok", "m", "x").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("Outlook draft create failed: no id");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("calls only createReply and the draft itself: no send, reply or forward", async () => {
    const f = seqFetch([created({ contentType: "html", content: "" }), 201], [{}, 200]);
    await createReplyDraft("tok", "m1", "x");
    const urls = f.mock.calls.map((c) => String(c[0]));
    expect(urls).toEqual([
      "https://graph.microsoft.com/v1.0/me/messages/m1/createReply",
      "https://graph.microsoft.com/v1.0/me/messages/d%2F1",
    ]);
    for (const u of urls) expect(u).not.toMatch(/\/(send|sendMail|reply|replyAll|forward)(?![\w-])/);
  });
});

describe("createReplyDraft addressed to a lead", () => {
  it("PATCHes the lead as the only recipient, no cc, the subject, and only our text (no quoted notice)", async () => {
    const f = seqFetch(
      [created({ contentType: "html", content: "<div>Lead assigned: Sam Sample, (506) 555-0142</div>" }), 201],
      [{ id: "d/1" }, 200],
    );
    const out = await createReplyDraft("tok", "m/1", "Hi Sam,\nThanks for reaching out.", { to: " sam.sample@example.test ", subject: "10 Example Court" });
    expect(out).toEqual({ id: "d/1", webLink: "https://outlook.example.test/d1" });
    expect(f).toHaveBeenCalledTimes(2);
    const [url2, init2] = f.mock.calls[1];
    expect(String(url2)).toBe("https://graph.microsoft.com/v1.0/me/messages/d%2F1");
    expect(init2.method).toBe("PATCH");
    expect(JSON.parse(init2.body)).toEqual({
      toRecipients: [{ emailAddress: { address: "sam.sample@example.test" } }],
      ccRecipients: [],
      subject: "10 Example Court",
      body: { contentType: "html", content: "<div>Hi Sam,<br>Thanks for reaching out.</div>" },
    });
    expect(init2.body).not.toContain("Lead assigned");
  });

  it("leaves the subject alone when none is given", async () => {
    const f = seqFetch([created(), 201], [{}, 200]);
    await createReplyDraft("tok", "m", "Hi", { to: "sam@example.test" });
    expect(JSON.parse(f.mock.calls[1][1].body)).not.toHaveProperty("subject");
  });

  it("without opts (or with no address) the PATCH is unchanged: body only, with the quote", async () => {
    for (const opts of [undefined, {}, { to: "  " }]) {
      const f = seqFetch([created({ contentType: "html", content: "<p>quoted</p>" }), 201], [{}, 200]);
      await createReplyDraft("tok", "m", "Hi", opts);
      expect(JSON.parse(f.mock.calls[1][1].body)).toEqual({ body: { contentType: "html", content: "<div>Hi</div><br><p>quoted</p>" } });
      expect(f).toHaveBeenCalledTimes(2);
    }
  });

  it("a failed PATCH deletes the misaddressed draft and throws with the status only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = seqFetch([created(), 201], [{ error: "secret email content" }, 400], [{}, 204]);
    const err = await createReplyDraft("tok", "m", "Secret draft text", { to: "sam@example.test" }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(400);
    expect(err.message).not.toMatch(/secret|Secret|sam@/);
    expect(f).toHaveBeenCalledTimes(3);
    expect(f.mock.calls[2][1].method).toBe("DELETE");
    expect(String(f.mock.calls[2][0])).toBe("https://graph.microsoft.com/v1.0/me/messages/d%2F1");
    expect(warn.mock.calls.flat().map(String).join(" ")).not.toMatch(/secret|Secret|sam@/);
    warn.mockRestore();
  });

  it("a PATCH with no answer also deletes the draft and throws with no status", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = seqFetch([created(), 201], new Error("The operation was aborted due to timeout"), [{}, 204]);
    const err = await createReplyDraft("tok", "m", "x", { to: "sam@example.test" }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBeUndefined();
    expect(f.mock.calls[2][1].method).toBe("DELETE");
    warn.mockRestore();
  });
});

describe("findDraftInConversation", () => {
  it("GETs the drafts folder with an escaped, encoded filter", async () => {
    const f = mockFetch({ value: [{ id: "d9", webLink: "https://outlook/d9" }] });
    const out = await findDraftInConversation("tok", "conv'1&x");
    const [url, init] = f.mock.calls[0];
    expect(init.method).toBe("GET");
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(init.headers.Prefer).toBe('IdType="ImmutableId"');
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

describe("findDraftInConversation for a lead", () => {
  const to = (a: string) => ({ emailAddress: { address: a } });

  it("selects the recipients and returns only a draft addressed to the lead alone (case ignored)", async () => {
    const f = seqFetch([{
      value: [
        { id: "d-fub", webLink: "https://outlook/fub", toRecipients: [to("leads@followupboss.com")], ccRecipients: [] },
        { id: "d-both", toRecipients: [to("sam@example.test"), to("erin@team.example.test")] },
        { id: "d-cc", toRecipients: [to("sam@example.test")], ccRecipients: [to("erin@team.example.test")] },
        { id: "d-ok", webLink: "https://outlook/ok", toRecipients: [to("SAM@example.test")], ccRecipients: [] },
      ],
    }, 200]);
    const out = await findDraftInConversation("tok", "c", { to: " sam@example.test " });
    expect(out).toEqual({ id: "d-ok", webLink: "https://outlook/ok" });
    const u = new URL(String(f.mock.calls[0][0]));
    expect(u.searchParams.get("$select")).toBe("id,webLink,toRecipients,ccRecipients");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("deletes (best effort) a draft in the conversation that is not addressed to the lead alone, and returns null", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = seqFetch(
      [{ value: [{ id: "d/fub", toRecipients: [to("leads@followupboss.com")] }, { id: "d-none" }] }, 200],
      [{}, 204],
      [{ error: "secret" }, 500],
    );
    expect(await findDraftInConversation("tok", "c", { to: "sam@example.test" })).toBeNull();
    expect(f.mock.calls.slice(1).map((c) => [String(c[0]), c[1].method])).toEqual([
      ["https://graph.microsoft.com/v1.0/me/messages/d%2Ffub", "DELETE"],
      ["https://graph.microsoft.com/v1.0/me/messages/d-none", "DELETE"],
    ]);
    const logged = warn.mock.calls.flat().map(String).join(" ");
    expect(logged).toContain("500");
    expect(logged).not.toMatch(/secret|followupboss/);
    warn.mockRestore();
  });
});

/** Every .ts file under a folder, recursively. */
function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return tsFiles(p);
    return e.isFile() && e.name.endsWith(".ts") ? [p] : [];
  });
}

const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
/** A Graph send, reply, replyAll or forward path: the word ends the path segment (so not /createReply, not ./reply-rules). */
const SEND_PATH = /\/(reply|replyAll|forward)(?![\w-])/;

describe("Agent Runway never sends mail", () => {
  const roots = ["../microsoft", "../mail"].map((d) => fileURLToPath(new URL(d, import.meta.url)));
  const files = roots.flatMap(tsFiles);

  it("scans every .ts file under lib/microsoft and lib/mail", () => {
    const names = files.map((f) => f.split(/[\\/]/).slice(-2).join("/"));
    expect(names).toEqual(expect.arrayContaining([
      "microsoft/mail-client.ts", "microsoft/alert-calendar.ts", "microsoft/calendar-client.ts",
      "mail/drafts-alerts.ts", "mail/reply-rules.ts", "mail/apply-message.ts", "mail/sync.ts",
    ]));
  });

  it("the path check catches send paths and lets createReply and module paths through", () => {
    for (const bad of ["/me/messages/x/reply'", "/me/messages/x/reply\"", "/me/messages/x/reply`", "/x/replyAll", "/x/forward?", "/x/reply/"]) {
      expect(bad).toMatch(SEND_PATH);
    }
    for (const ok of ["/me/messages/x/createReply", "./reply-rules", "/x/replyOwed"]) {
      expect(ok).not.toMatch(SEND_PATH);
    }
  });

  it.each(files.map((f) => [f.split(/[\\/]/).slice(-2).join("/"), f]))("%s has no send, sendMail, reply, replyAll or forward endpoint", (_name, file) => {
    const src = stripComments(readFileSync(file, "utf8"));
    expect(src).not.toContain("/send");
    expect(src).not.toContain("sendMail");
    expect(src).not.toMatch(SEND_PATH);
  });
});
