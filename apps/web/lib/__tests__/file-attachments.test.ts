import { describe, it, expect, vi, beforeEach } from "vitest";

const getOrCreate = vi.fn();
const addDoc = vi.fn();
const record = vi.fn();

vi.mock("@agent-runway/core/lib/deal-documents/deal-files", async (orig) => ({
  ...(await orig<typeof import("@agent-runway/core/lib/deal-documents/deal-files")>()),
  getOrCreateDealFile: (...a: unknown[]) => getOrCreate(...a),
  addDealDocument: (...a: unknown[]) => addDoc(...a),
}));
vi.mock("../mail/assistant-writes", () => ({ recordAssistantWrites: (...a: unknown[]) => record(...a) }));

import { fileEmailAttachments } from "../mail/file-attachments";
import { fakeSupabase } from "@/lib/ai/__tests__/helpers/fake-supabase";

const KB = 1024;
let existingFile: unknown;
let uploadError: { message: string; statusCode?: string } | null;
const uploads: Array<{ path: string; opts: unknown }> = [];

let filedNames: string[];

function makeAdmin() {
  return {
    from: (table: string) =>
      table === "deal_documents"
        ? {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: async () => ({ data: filedNames.map((file_name) => ({ file_name })), error: null }),
                }),
              }),
            }),
          }
        : {
            select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: existingFile }) }) }) }),
          },
    storage: {
      from: () => ({
        upload: async (path: string, _b: Uint8Array, opts: unknown) => {
          uploads.push({ path, opts });
          return { error: uploadError };
        },
      }),
    },
  };
}

const att = (name: string, over: Record<string, unknown> = {}) => ({
  id: `id-${name}`, name, contentType: "application/pdf", size: 50 * KB, isInline: false, ...over,
});
const msg = (attachments: ReturnType<typeof att>[]) => ({ graph_id: "m1", received_at: "2026-12-01T10:00:00Z", attachments });
const pdf = (n = 50 * KB) => new Uint8Array(n).fill(7);

function run(attachments: ReturnType<typeof att>[], names: string[], getBytes?: (...a: unknown[]) => unknown) {
  const graph = { getAttachmentBytes: vi.fn(getBytes ?? (async () => ({ bytes: pdf(), contentType: "application/pdf" }))) };
  return fileEmailAttachments(
    { admin: makeAdmin() as never, graph: graph as never, accessToken: "tok" },
    {
      userId: "u1", dealRef: { pipelineDealId: "d1" }, message: msg(attachments),
      documents: names.map((attachmentName) => ({ attachmentName, docType: "listing_agreement" })),
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  uploads.length = 0;
  existingFile = { id: "f1" };
  filedNames = [];
  uploadError = null;
  getOrCreate.mockResolvedValue({ id: "f1" });
  addDoc.mockImplementation(async (_d: unknown, _u: string, a: Record<string, unknown>) => ({
    document: { id: "doc1", ...a }, duplicate: false,
  }));
});

describe("fileEmailAttachments", () => {
  it("counts an attachment already filed from this message as a duplicate without downloading it", async () => {
    filedNames = ["PA.pdf"];
    const getBytes = vi.fn(async () => ({ bytes: pdf(), contentType: "application/pdf" }));
    const r = await run([att("PA.pdf"), att("Other.pdf")], ["PA.pdf", "Other.pdf"], getBytes);
    expect(r).toEqual({ filed: 1, duplicates: 1, skipped: [] });
    expect(getBytes).toHaveBeenCalledTimes(1);
    expect(getBytes.mock.calls[0]).toEqual(["tok", "m1", "id-Other.pdf"]);
  });

  it("skips a document already filed from this message when the transaction's file sits on its pipeline deal", async () => {
    const { client } = fakeSupabase({
      transactions: [{ id: "t1", user_id: "u1", pipeline_deal_id: "pd1" }],
      deal_files: [{ id: "f-pd", user_id: "u1", pipeline_deal_id: "pd1", transaction_id: null }],
      deal_documents: [{ id: "doc-0", user_id: "u1", deal_file_id: "f-pd", source_message_id: "m1", file_name: "PA.pdf" }],
    });
    const getBytes = vi.fn();
    const r = await fileEmailAttachments(
      { admin: client, graph: { getAttachmentBytes: getBytes }, accessToken: "tok" },
      { userId: "u1", dealRef: { transactionId: "t1" }, message: msg([att("PA.pdf")]), documents: [{ attachmentName: "PA.pdf", docType: "listing_agreement" }] },
    );
    expect(r).toEqual({ filed: 0, duplicates: 1, skipped: [] });
    expect(getBytes).not.toHaveBeenCalled();
    expect(getOrCreate).not.toHaveBeenCalled();
  });

  it("files an attachment and records the write", async () => {
    const r = await run([att("PA.pdf")], ["PA.pdf"]);
    expect(r).toEqual({ filed: 1, duplicates: 0, skipped: [] });
    expect(uploads[0].opts).toEqual({ contentType: "application/pdf", upsert: false });
    expect(addDoc.mock.calls[0][2]).toMatchObject({ dealFileId: "f1", fileName: "PA.pdf", source: "email", sourceMessageId: "m1", receivedAt: "2026-12-01T10:00:00Z", docType: "listing_agreement" });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][3]).toBe("documents");
    expect(record.mock.calls[0][4].map((w: { table: string }) => w.table)).toEqual(["deal_documents"]);
  });

  it("records the deal file too when it was newly created", async () => {
    existingFile = null;
    getOrCreate.mockImplementation(async () => { existingFile = { id: "f1" }; return { id: "f1" }; });
    await run([att("PA.pdf")], ["PA.pdf"]);
    expect(record.mock.calls[0][4].map((w: { table: string }) => w.table)).toEqual(["deal_files", "deal_documents"]);
  });

  it("counts the same bytes twice as one filed and one duplicate", async () => {
    addDoc
      .mockImplementationOnce(async (_d: unknown, _u: string, a: Record<string, unknown>) => ({ document: { id: "d1", ...a }, duplicate: false }))
      .mockImplementationOnce(async (_d: unknown, _u: string, a: Record<string, unknown>) => ({ document: { id: "d1", ...a }, duplicate: true }));
    const r = await run([att("A.pdf"), att("B.pdf")], ["A.pdf", "B.pdf"]);
    expect(r.filed).toBe(1);
    expect(r.duplicates).toBe(1);
    expect(record.mock.calls[0][4]).toHaveLength(1);
  });

  it("treats an already-exists storage error as stored", async () => {
    uploadError = { message: "The resource already exists", statusCode: "409" };
    const r = await run([att("PA.pdf")], ["PA.pdf"]);
    expect(r.filed).toBe(1);
  });

  it("reports other storage errors as download_failed", async () => {
    uploadError = { message: "bucket exploded" };
    const r = await run([att("PA.pdf")], ["PA.pdf"]);
    expect(r.skipped).toEqual([{ name: "PA.pdf", reason: "download_failed" }]);
  });

  it("skips an inline attachment", async () => {
    const r = await run([att("logo.png", { isInline: true, contentType: "image/png" })], ["logo.png"]);
    expect(r.skipped).toEqual([{ name: "logo.png", reason: "inline" }]);
    expect(r.filed).toBe(0);
  });

  it("skips a small non-inline image as inline", async () => {
    const r = await run([att("sig.png", { contentType: "image/png", size: 5 * KB })], ["sig.png"]);
    expect(r.skipped).toEqual([{ name: "sig.png", reason: "inline" }]);
  });

  it("skips .ics and .vcf as type", async () => {
    const r = await run([att("invite.ics", { contentType: "text/calendar" }), att("c.vcf", { contentType: "text/vcard" })], ["invite.ics", "c.vcf"]);
    expect(r.skipped).toEqual([{ name: "invite.ics", reason: "type" }, { name: "c.vcf", reason: "type" }]);
  });

  it("skips a 60 MB attachment as size without downloading", async () => {
    const r = await run([att("big.pdf", { size: 60 * 1024 * KB })], ["big.pdf"]);
    expect(r.skipped).toEqual([{ name: "big.pdf", reason: "size" }]);
  });

  it("reports a name not in the attachments as not_found", async () => {
    const r = await run([att("PA.pdf")], ["Other.pdf"]);
    expect(r.skipped).toEqual([{ name: "Other.pdf", reason: "not_found" }]);
  });

  it("matches case-insensitively when exactly one attachment matches", async () => {
    const r = await run([att("pa.PDF")], ["PA.pdf"]);
    expect(r.filed).toBe(1);
  });

  it("does not guess when two attachments match case-insensitively", async () => {
    const r = await run([att("pa.pdf"), att("PA.PDF")], ["Pa.pdf"]);
    expect(r.skipped).toEqual([{ name: "Pa.pdf", reason: "not_found" }]);
  });

  it("maps an unknown docType to other", async () => {
    const graph = { getAttachmentBytes: async () => ({ bytes: pdf(), contentType: "application/pdf" }) };
    await fileEmailAttachments(
      { admin: makeAdmin() as never, graph: graph as never, accessToken: "t" },
      { userId: "u1", dealRef: { pipelineDealId: "d1" }, message: msg([att("PA.pdf")]), documents: [{ attachmentName: "PA.pdf", docType: "made_up" }] },
    );
    expect(addDoc.mock.calls[0][2].docType).toBe("other");
  });

  it("continues after a download 404", async () => {
    let n = 0;
    const r = await run([att("A.pdf"), att("B.pdf")], ["A.pdf", "B.pdf"], async () => {
      if (n++ === 0) throw Object.assign(new Error("gone"), { status: 404 });
      return { bytes: pdf(), contentType: "application/pdf" };
    });
    expect(r.skipped).toEqual([{ name: "A.pdf", reason: "download_failed" }]);
    expect(r.filed).toBe(1);
  });
});
