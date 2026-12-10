/**
 * Deal file helpers and writers. Fake db with the unique keys the real tables
 * have (deal_files per pipeline deal / transaction, deal_documents per
 * file + sha). Every id and name is made up.
 */
import { describe, expect, it, vi } from "vitest";
import { FakeDb } from "./ai-ledger-fixtures";
import {
  addDealDocument,
  dealDocumentPath,
  findDealFile,
  getOrCreateDealFile,
  isOwnStoragePath,
  linkDealFileToTransaction,
  safeStorageName,
} from "../deal-documents/deal-files";
import { recordPipelineDealClose } from "../record-pipeline-deal-close";

const UNIQUE: Record<string, string[][]> = {
  deal_files: [["user_id", "pipeline_deal_id"], ["user_id", "transaction_id"]],
  deal_documents: [["deal_file_id", "content_sha256"]],
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
class UniqueDb extends FakeDb {
  from(table: string): any {
    const q = super.from(table) as unknown as { insert: (v: unknown) => unknown };
    const insert = q.insert.bind(q);
    q.insert = (v: unknown) => {
      const row = v as Record<string, unknown>;
      for (const cols of UNIQUE[table] ?? []) {
        if (cols.some((c) => row[c] == null)) continue;
        if (this.rows(table).some((r) => cols.every((c) => r[c] === row[c]))) {
          return Promise.resolve({ data: null, error: { message: "duplicate key", code: "23505" } });
        }
      }
      return insert(v);
    };
    return q;
  }
}

/** fn_link_deal_file_to_transaction, reduced: merge the transaction's own file into the deal's. */
const linkRpc = (args: Record<string, unknown>, db: FakeDb) => {
  const files = db.rows("deal_files");
  const pd = files.find((f) => f.pipeline_deal_id === args.p_pipeline_deal_id);
  const tx = files.find((f) => f.transaction_id === args.p_transaction_id);
  if (pd && tx && pd !== tx) {
    for (const d of db.rows("deal_documents")) if (d.deal_file_id === tx.id) d.deal_file_id = pd.id;
    db.tables.deal_files = files.filter((f) => f !== tx);
  }
  if (pd) pd.transaction_id = args.p_transaction_id;
  return { data: pd?.id ?? null, error: null };
};

const doc = (fileId: string, sha: string) => ({
  dealFileId: fileId, docType: "survey", fileName: "a.pdf", storagePath: `u1/${fileId}/${sha}-a.pdf`,
  mimeType: "application/pdf", sizeBytes: 10, sha256: sha, source: "manual" as const,
});

describe("safeStorageName", () => {
  it("strips directories and dots", () => {
    expect(safeStorageName("../../etc/passwd")).toBe("passwd");
    expect(safeStorageName("..")).toBe("document");
  });
  it("keeps the extension and only safe characters", () => {
    const n = safeStorageName("Offer – Pat Café (signed).pdf");
    expect(n.endsWith(".pdf")).toBe(true);
    expect(n).toMatch(/^[A-Za-z0-9._-]+$/);
  });
  it("falls back to document", () => {
    expect(safeStorageName("")).toBe("document");
  });
  it("caps length and keeps .pdf", () => {
    const n = safeStorageName(`${"x".repeat(300)}.pdf`);
    expect(n.length).toBeLessThanOrEqual(120);
    expect(n.endsWith(".pdf")).toBe(true);
  });
});

describe("dealDocumentPath", () => {
  it("builds user/file/sha16-name", () => {
    expect(dealDocumentPath("u1", "f1", "abcdef0123456789ff", "a b.pdf")).toBe("u1/f1/abcdef0123456789-a-b.pdf");
  });
});

describe("isOwnStoragePath", () => {
  it("accepts the user's own prefix", () => {
    expect(isOwnStoragePath("u1", "u1/f1/abc-a.pdf")).toBe(true);
  });
  it("rejects other prefixes, dot-dot segments and look-alikes", () => {
    expect(isOwnStoragePath("u1", "u2/f1/a.pdf")).toBe(false);
    expect(isOwnStoragePath("u1", "u1/../u2/f1/a.pdf")).toBe(false);
    expect(isOwnStoragePath("u1", "u10/f1/a.pdf")).toBe(false);
    expect(isOwnStoragePath("u1", "u1/")).toBe(false);
    expect(isOwnStoragePath("", "/a")).toBe(false);
    expect(isOwnStoragePath("u1", "/u1/a.pdf")).toBe(false);
  });
});

describe("getOrCreateDealFile", () => {
  it("returns the same file for the same pipeline deal", async () => {
    const db = new UniqueDb({});
    const a = await getOrCreateDealFile(db, "u1", { pipelineDealId: "pd1" });
    const b = await getOrCreateDealFile(db, "u1", { pipelineDealId: "pd1" });
    expect(b.id).toBe(a.id);
    expect(db.rows("deal_files")).toHaveLength(1);
  });
  it("finds a closed deal's file by transaction through the pipeline link", async () => {
    const db = new UniqueDb({ transactions: [{ id: "t1", user_id: "u1", pipeline_deal_id: "pd1" }] });
    const a = await getOrCreateDealFile(db, "u1", { pipelineDealId: "pd1" });
    const b = await getOrCreateDealFile(db, "u1", { transactionId: "t1" });
    expect(b.id).toBe(a.id);
  });
});

describe("findDealFile", () => {
  it("finds a closed deal's file on its pipeline deal and never creates one", async () => {
    const db = new UniqueDb({ transactions: [{ id: "t1", user_id: "u1", pipeline_deal_id: "pd1" }, { id: "t2", user_id: "u1", pipeline_deal_id: null }] });
    expect(await findDealFile(db, "u1", { transactionId: "t1" })).toBeNull();
    expect(await findDealFile(db, "u1", { transactionId: "t2" })).toBeNull();
    expect(db.rows("deal_files")).toHaveLength(0);
    const pd = await getOrCreateDealFile(db, "u1", { pipelineDealId: "pd1" });
    expect((await findDealFile(db, "u1", { transactionId: "t1" }))?.id).toBe(pd.id);
    expect((await findDealFile(db, "u1", { pipelineDealId: "pd1" }))?.id).toBe(pd.id);
    expect(await findDealFile(db, "u2", { pipelineDealId: "pd1" })).toBeNull();
  });
});

describe("addDealDocument", () => {
  it("flags the second identical file as a duplicate and keeps one row", async () => {
    const db = new UniqueDb({});
    const file = await getOrCreateDealFile(db, "u1", { pipelineDealId: "pd1" });
    const first = await addDealDocument(db, "u1", doc(file.id, "sha-1"));
    const second = await addDealDocument(db, "u1", doc(file.id, "sha-1"));
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.document.id).toBe(first.document.id);
    expect(db.rows("deal_documents")).toHaveLength(1);
  });

  it("writes doc_type_source from docTypeSource and defaults to assistant", async () => {
    const db = new UniqueDb({});
    const file = await getOrCreateDealFile(db, "u1", { pipelineDealId: "pd1" });
    const chosen = await addDealDocument(db, "u1", { ...doc(file.id, "sha-u"), docTypeSource: "user" });
    const plain = await addDealDocument(db, "u1", doc(file.id, "sha-d"));
    expect(chosen.document.doc_type_source).toBe("user");
    expect(plain.document.doc_type_source).toBe("assistant");
  });
});

describe("linkDealFileToTransaction", () => {
  it("calls the merge function with the deal and transaction ids", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: "f1", error: null });
    await linkDealFileToTransaction({ from: vi.fn(), rpc } as never, "u1", "pd1", "t1");
    expect(rpc).toHaveBeenCalledWith("fn_link_deal_file_to_transaction", {
      p_pipeline_deal_id: "pd1",
      p_transaction_id: "t1",
    });
  });
  it("propagates an error", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: "not yours" } });
    await expect(linkDealFileToTransaction({ from: vi.fn(), rpc } as never, "u1", "pd1", "t1")).rejects.toThrow("not yours");
  });
  it("makes the deal's documents reachable by transaction, and merges an existing transaction file", async () => {
    const db = new UniqueDb({}, { fn_link_deal_file_to_transaction: linkRpc });
    const pdFile = await getOrCreateDealFile(db, "u1", { pipelineDealId: "pd1" });
    await addDealDocument(db, "u1", doc(pdFile.id, "sha-a"));
    const txFile = await getOrCreateDealFile(db, "u1", { transactionId: "t1" });
    await addDealDocument(db, "u1", doc(txFile.id, "sha-b"));
    await linkDealFileToTransaction(db, "u1", "pd1", "t1");
    const viaTx = await getOrCreateDealFile(db, "u1", { transactionId: "t1" });
    expect(viaTx.id).toBe(pdFile.id);
    expect(db.rows("deal_documents").filter((d) => d.deal_file_id === viaTx.id)).toHaveLength(2);
  });
});

describe("recordPipelineDealClose hand-off", () => {
  const close = {
    userId: "u1",
    deal: { id: "pd1", address: "1 Test St", estimated_price: 300000, original_estimated_price: null },
    clientName: "Test Client", salePrice: 300000, commissionPct: 0.025, side: "buyer" as const, date: "2026-12-01",
  };
  it("links the deal file to the new transaction", async () => {
    const calls: unknown[] = [];
    const db = new FakeDb({ pipeline_deals: [{ id: "pd1", user_id: "u1", stage: "under_contract" }] }, {
      fn_link_deal_file_to_transaction: (args) => { calls.push(args); return { data: null, error: null }; },
    });
    // supabase-js insert().select().single() needs a single-row result; adapt the fake.
    const real = db.from.bind(db);
    (db as unknown as { from: unknown }).from = (t: string) => {
      const q = real(t) as unknown as Record<string, (...a: unknown[]) => unknown>;
      if (t === "transactions") {
        return { insert: (v: Record<string, unknown>) => { db.rows(t).push({ ...v, id: "t1" }); return { select: () => ({ single: async () => ({ data: { id: "t1" }, error: null }) }) }; } };
      }
      return q;
    };
    const res = await recordPipelineDealClose(db as never, close);
    expect(res).toEqual({ ok: true, transactionId: "t1" });
    expect(calls).toEqual([{ p_pipeline_deal_id: "pd1", p_transaction_id: "t1" }]);
  });
  it("still succeeds when the link fails", async () => {
    const db = new FakeDb({ pipeline_deals: [{ id: "pd1", user_id: "u1" }] }, {
      fn_link_deal_file_to_transaction: () => ({ data: null, error: { message: "boom" } }),
    });
    const real = db.from.bind(db);
    (db as unknown as { from: unknown }).from = (t: string) =>
      t === "transactions"
        ? { insert: () => ({ select: () => ({ single: async () => ({ data: { id: "t1" }, error: null }) }) }) }
        : real(t);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await recordPipelineDealClose(db as never, close);
    expect(res).toEqual({ ok: true, transactionId: "t1" });
    spy.mockRestore();
  });
});
