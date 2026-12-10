/**
 * Moving or retyping a deal document keeps its conditions with the right
 * deal: a moved APS takes its conditions along, conditions a moved or
 * retyped document closed open again, and the document is read again.
 * In-memory tables shared by a fake user client and a fake admin client.
 * Made-up ids, no network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memorySupabase, type Row } from "./helpers/memory-supabase";

const USER = "00000000-0000-4000-8000-000000000001";
const OTHER_USER = "00000000-0000-4000-8000-000000000002";
const F1 = "00000000-0000-4000-8000-0000000000f1";
const F2 = "00000000-0000-4000-8000-0000000000f2";

let tables: Record<string, Row[]>;
let userDb: ReturnType<typeof memorySupabase>;
let adminDb: ReturnType<typeof memorySupabase>;
let signedIn: { id: string } | null;

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: signedIn } }) },
    from: (t: string) => (userDb.client as unknown as { from: (t: string) => unknown }).from(t),
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => adminDb.client,
}));
vi.mock("@agent-runway/core/lib/deal-documents/deal-files", async (orig) => ({
  ...(await orig<typeof import("@agent-runway/core/lib/deal-documents/deal-files")>()),
  getOrCreateDealFile: async (_db: unknown, _user: string, ref: { transactionId?: string; pipelineDealId?: string }) =>
    tables.deal_files!.find((f) => f.transaction_id === ref.transactionId || f.pipeline_deal_id === ref.pipelineDealId),
}));

import { getDealFile, moveDealDocument, setDealDocType } from "@/lib/actions/deal-file-actions";

function cond(id: string, over: Row = {}): Row {
  return {
    id, user_id: USER, deal_file_id: F1, kind: "inspection", label: "Home inspection", status: "open",
    deadline: "2026-12-15", alert_sent_at: null, source_document_id: "aps-1",
    satisfied_by_document_id: null, satisfied_on: null, ...over,
  };
}

function docRow(id: string, over: Row = {}): Row {
  return {
    id, user_id: USER, deal_file_id: F1, doc_type: "aps", doc_type_source: "assistant",
    read_status: "read", read_attempts: 1, received_at: "2026-12-01T12:00:00Z", doc_date: null,
    reading: { coSigned: true, acceptanceDate: "2026-12-01" }, ...over,
  };
}

const byId = (table: string, id: string) => tables[table]!.find((r) => r.id === id)!;

beforeEach(() => {
  signedIn = { id: USER };
  tables = {
    deal_files: [
      { id: F1, user_id: USER, transaction_id: "t1", pipeline_deal_id: null, rural: false, condo: false, new_construction: false, not_needed: [] },
      { id: F2, user_id: USER, transaction_id: "t2", pipeline_deal_id: null, rural: false, condo: false, new_construction: false, not_needed: [] },
    ],
    transactions: [
      { id: "t1", user_id: USER, side: "buyer" },
      { id: "t2", user_id: USER, side: "buyer" },
    ],
    deal_documents: [
      docRow("aps-1"),
      docRow("waiver-1", { doc_type: "fulfillment_waiver", received_at: "2026-12-02T12:00:00Z" }),
    ],
    deal_conditions: [
      cond("c-insp", { status: "fulfilled", satisfied_by_document_id: "waiver-1", satisfied_on: "2026-12-05" }),
      cond("c-fin", { kind: "financing", label: "Financing" }),
      cond("c-other-user", { user_id: OTHER_USER, satisfied_by_document_id: "waiver-1", status: "waived" }),
    ],
    deal_parties: [],
  };
  userDb = memorySupabase(tables);
  adminDb = memorySupabase(tables);
});

describe("moveDealDocument", () => {
  it("takes the APS's conditions to the new deal file and reads the APS again", async () => {
    const res = await moveDealDocument("aps-1", { transactionId: "t2" });

    expect(res).toEqual({ ok: true });
    expect(byId("deal_documents", "aps-1")).toMatchObject({ deal_file_id: F2, read_status: "pending", read_attempts: 0 });
    expect(byId("deal_conditions", "c-insp").deal_file_id).toBe(F2);
    expect(byId("deal_conditions", "c-fin").deal_file_id).toBe(F2);
    // Every admin write is narrowed to the signed-in user.
    for (const w of adminDb.log) expect(w.filters).toContainEqual(["eq", "user_id", USER]);
    expect(userDb.log.every((w) => w.table === "deal_documents")).toBe(true);
  });

  it("on a kind and label clash keeps the target's row and leaves the source's where it was", async () => {
    tables.deal_conditions!.push(cond("c-there", { deal_file_id: F2, label: "HOME INSPECTION", source_document_id: "aps-2" }));

    await moveDealDocument("aps-1", { transactionId: "t2" });

    expect(byId("deal_conditions", "c-insp").deal_file_id).toBe(F1);
    expect(byId("deal_conditions", "c-there")).toMatchObject({ deal_file_id: F2, label: "HOME INSPECTION" });
    expect(byId("deal_conditions", "c-fin").deal_file_id).toBe(F2);
  });

  it("a moved waiver opens again the conditions it closed on the old file, and is read again", async () => {
    await moveDealDocument("waiver-1", { transactionId: "t2" });

    expect(byId("deal_conditions", "c-insp")).toMatchObject({
      deal_file_id: F1,
      status: "open",
      satisfied_by_document_id: null,
      satisfied_on: null,
    });
    expect(byId("deal_conditions", "c-other-user")).toMatchObject({ status: "waived", satisfied_by_document_id: "waiver-1" });
    expect(byId("deal_documents", "waiver-1")).toMatchObject({ deal_file_id: F2, read_status: "pending", read_attempts: 0 });
  });

  it("moving to the file it is already on changes nothing", async () => {
    const res = await moveDealDocument("aps-1", { transactionId: "t1" });
    expect(res).toEqual({ ok: true });
    expect(adminDb.log).toHaveLength(0);
    expect(byId("deal_documents", "aps-1")).toMatchObject({ read_status: "read", read_attempts: 1 });
  });

  it("touches nothing for a document that isn't the user's", async () => {
    byId("deal_documents", "aps-1").user_id = OTHER_USER;
    const res = await moveDealDocument("aps-1", { transactionId: "t2" });
    expect(res.ok).toBe(false);
    expect(adminDb.log).toHaveLength(0);
    expect(byId("deal_conditions", "c-fin").deal_file_id).toBe(F1);
  });
});

describe("setDealDocType", () => {
  it("retyping a waiver reads it again and opens the conditions it closed", async () => {
    const res = await setDealDocType("waiver-1", "other");

    expect(res).toEqual({ ok: true });
    expect(byId("deal_documents", "waiver-1")).toMatchObject({
      doc_type: "other",
      doc_type_source: "user",
      read_status: "pending",
      read_attempts: 0,
    });
    expect(byId("deal_conditions", "c-insp")).toMatchObject({ status: "open", satisfied_by_document_id: null, satisfied_on: null });
    expect(byId("deal_conditions", "c-other-user").status).toBe("waived");
    for (const w of adminDb.log) expect(w.filters).toContainEqual(["eq", "user_id", USER]);
  });

  it("retyping a document into an APS reads it again", async () => {
    tables.deal_documents!.push(docRow("doc-3", { doc_type: "offer" }));
    await setDealDocType("doc-3", "aps");
    expect(byId("deal_documents", "doc-3")).toMatchObject({ doc_type: "aps", read_status: "pending", read_attempts: 0 });
  });

  it("a retype between types that carry no conditions, or to the same type, is not read again", async () => {
    tables.deal_documents!.push(docRow("doc-3", { doc_type: "offer" }));
    expect(await setDealDocType("doc-3", "home_inspection")).toEqual({ ok: true });
    await setDealDocType("aps-1", "aps");
    expect(adminDb.log).toHaveLength(0);
    expect(byId("deal_documents", "doc-3")).toMatchObject({ doc_type: "home_inspection", read_status: "read", read_attempts: 1 });
    expect(byId("deal_documents", "aps-1")).toMatchObject({ doc_type_source: "user", read_status: "read" });
  });
});

describe("getDealFile apsRead", () => {
  it("is false with only an amendment read, true once the APS is read", async () => {
    tables.deal_documents = [docRow("amend-1", { doc_type: "amendment" }), docRow("aps-1", { read_status: "pending" })];
    userDb = memorySupabase(tables);
    const first = await getDealFile({ transactionId: "t1" });
    expect(first.ok && first.apsRead).toBe(false);

    byId("deal_documents", "aps-1").read_status = "read";
    const second = await getDealFile({ transactionId: "t1" });
    expect(second.ok && second.apsRead).toBe(true);
  });
});

describe("getDealFile governing agreement", () => {
  it("returns the latest signed APS, hides replaced conditions and reads the APS as present", async () => {
    tables.deal_documents = [
      docRow("aps-old", { reading: { coSigned: true, acceptanceDate: "2026-11-01" } }),
      docRow("aps-new", { reading: { coSigned: true, acceptanceDate: "2026-12-03" } }),
    ];
    tables.deal_conditions = [cond("c-old", { status: "replaced" }), cond("c-new", { label: "Financing", kind: "financing" })];
    userDb = memorySupabase(tables);
    const res = await getDealFile({ transactionId: "t1" });
    expect(res.ok && res.governing).toEqual({ documentId: "aps-new", acceptanceDate: "2026-12-03" });
    expect(res.ok && res.apsRead).toBe(true);
    expect(res.ok && res.conditionRows.map((r) => r.condition.id)).toEqual(["c-new"]);
  });

  it("has no governing agreement when the only APS is not co-signed", async () => {
    tables.deal_documents = [docRow("aps-1", { reading: { coSigned: false, acceptanceDate: "2026-12-01" } })];
    userDb = memorySupabase(tables);
    const res = await getDealFile({ transactionId: "t1" });
    expect(res.ok && res.governing).toBeNull();
    expect(res.ok && res.apsRead).toBe(false);
    expect(res.ok && res.conditionRows).toEqual([]);
  });
});
