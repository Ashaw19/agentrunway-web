/**
 * Moving or retyping a deal document keeps its conditions with the right
 * deal: a moved APS takes its conditions along, conditions a moved or
 * retyped document closed open again, and the document is read again.
 * In-memory tables shared by a fake user client and a fake admin client.
 * Made-up ids, no network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memorySupabase, type Row } from "./helpers/memory-supabase";
import { noSignedApsLine } from "@/components/deal-documents/condition-view";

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

import { getDealFile, moveDealDocument, readDocumentAgain, setDealDocType } from "@/lib/actions/deal-file-actions";

function cond(id: string, over: Row = {}): Row {
  return {
    id, user_id: USER, deal_file_id: F1, kind: "inspection", label: "Home inspection", status: "open",
    benefits: "buyer", deadline: "2026-12-15", deadline_text: null, clause_quote: "Subject to it.",
    alert_sent_at: null, source_document_id: "aps-1", satisfied_by_document_id: null, satisfied_on: null, ...over,
  };
}

/** A stored condition reading that matches cond() with the same kind and label. */
const readCond = (kind: string, label: string) => ({
  kind, label, benefits: "buyer", deadline: "2026-12-15", deadlineText: null, clauseQuote: "Subject to it.",
});

/** The APS on file lists both conditions, so a recompute keeps them as they are. */
const APS_READING = {
  coSigned: true,
  acceptanceDate: "2026-12-01",
  conditions: [readCond("inspection", "Home inspection"), readCond("financing", "Financing")],
};

function docRow(id: string, over: Row = {}): Row {
  return {
    id, user_id: USER, deal_file_id: F1, doc_type: "aps", doc_type_source: "assistant", file_name: `${id}.pdf`,
    read_status: "read", read_attempts: 1, received_at: "2026-12-01T12:00:00Z", doc_date: null,
    reading: APS_READING, ...over,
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

  it("retyping a waiver never reopens a condition that is replaced", async () => {
    tables.deal_conditions!.push(cond("c-old", { kind: "survey", label: "Survey", status: "replaced", satisfied_by_document_id: "waiver-1", satisfied_on: "2026-12-05" }));
    await setDealDocType("waiver-1", "other");
    expect(byId("deal_conditions", "c-old")).toMatchObject({ status: "replaced", satisfied_by_document_id: "waiver-1" });
    expect(byId("deal_conditions", "c-insp").status).toBe("open");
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
    tables.deal_documents = [docRow("amend-1", { doc_type: "amendment" }), docRow("aps-1", { read_status: "pending", reading: null })];
    userDb = memorySupabase(tables);
    const first = await getDealFile({ transactionId: "t1" });
    expect(first.ok && first.apsRead).toBe(false);

    Object.assign(byId("deal_documents", "aps-1"), { read_status: "read", reading: APS_READING });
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

describe("getDealFile while the file is held", () => {
  it("shows the conditions on file under the latest APS, with no acceptance date and no unsigned line", async () => {
    // 00206 re-queued aps-1: its reading is from before coSigned.
    tables.deal_documents = [docRow("aps-1", { read_status: "pending", reading: { acceptanceDate: "2026-12-01", conditions: [] } })];
    tables.deal_conditions = [cond("c-insp"), cond("c-fin", { kind: "financing", label: "Financing" }), cond("c-gone", { kind: "survey", label: "Survey", status: "replaced" })];
    userDb = memorySupabase(tables);

    const res = await getDealFile({ transactionId: "t1" });

    expect(res.ok && res.apsRead).toBe(true);
    expect(res.ok && res.governing).toEqual({ documentId: "aps-1", acceptanceDate: null });
    if (res.ok) expect(noSignedApsLine(res.governing, res.documents)).toBeNull();
    expect(res.ok && res.conditionRows.map((r) => r.condition.id).sort()).toEqual(["c-fin", "c-insp"]);
  });

  it("keeps the governing heading when a signed agreement is still known", async () => {
    tables.deal_documents = [
      docRow("aps-2", { reading: { ...APS_READING, acceptanceDate: "2026-12-03" } }),
      docRow("amend-1", { doc_type: "amendment", read_status: "pending" }),
    ];
    userDb = memorySupabase(tables);

    const res = await getDealFile({ transactionId: "t1" });

    expect(res.ok && res.governing).toEqual({ documentId: "aps-2", acceptanceDate: "2026-12-03" });
    expect(res.ok && res.conditionRows.map((r) => r.condition.id).sort()).toEqual(["c-fin", "c-insp"]);
  });
});

describe("conditions follow a retype or a move at once", () => {
  /** The ai_run_writes rows recorded (the fake keeps a batch insert as one payload). */
  const ledger = () => adminDb.log.filter((w) => w.table === "ai_run_writes").flatMap((w) => w.payload as unknown as Row[]);

  it("retyping the governing APS as an offer replaces its conditions now, in the ledger under the document", async () => {
    const res = await setDealDocType("aps-1", "offer");

    expect(res).toEqual({ ok: true });
    expect(byId("deal_conditions", "c-insp").status).toBe("replaced");
    expect(byId("deal_conditions", "c-fin").status).toBe("replaced");
    expect(byId("deal_conditions", "c-other-user").status).toBe("waived");
    // No signed agreement left: flagged first, under the document, then replaced.
    // (status is the column default, open; the in-memory table doesn't apply defaults.)
    expect(tables.assistant_flags!.map((f) => [f.title, f.deal_file_id, f.kind])).toEqual([
      ["No signed agreement found after re-reading aps-1.pdf. Check that it is signed.", F1, "document_change"],
    ]);
    expect(ledger().map((r) => [r.table_name, r.tool_call_id])).toEqual([
      ["assistant_flags", "doc:aps-1:reading"],
      ["deal_conditions", "doc:aps-1:reading"],
      ["deal_conditions", "doc:aps-1:reading"],
    ]);
  });

  it("retyping a document into an APS changes nothing until it is read again", async () => {
    tables.deal_documents!.push(docRow("doc-3", { doc_type: "offer", received_at: "2026-12-04T12:00:00Z" }));
    await setDealDocType("doc-3", "aps");
    expect(byId("deal_conditions", "c-insp").status).toBe("fulfilled");
    expect(byId("deal_conditions", "c-fin").status).toBe("open");
    expect(ledger()).toHaveLength(0);
  });

  it("the file an APS leaves has its conditions worked out again: one left behind is replaced", async () => {
    tables.deal_conditions!.push(cond("c-there", { deal_file_id: F2, label: "HOME INSPECTION", source_document_id: "aps-2" }));

    await moveDealDocument("aps-1", { transactionId: "t2" });

    expect(byId("deal_conditions", "c-insp")).toMatchObject({ deal_file_id: F1, status: "replaced" });
    expect(byId("deal_conditions", "c-fin")).toMatchObject({ deal_file_id: F2, status: "open" });
  });
});
});

describe("readDocumentAgain", () => {
  it("puts a failed document back in the read queue with all its attempts, keeping its type", async () => {
    tables.deal_documents!.push(docRow("frozen-1", { read_status: "failed", read_attempts: 3, reading: { acceptanceDate: "2026-12-01" } }));

    expect(await readDocumentAgain("frozen-1")).toEqual({ ok: true });

    expect(byId("deal_documents", "frozen-1")).toMatchObject({
      doc_type: "aps",
      doc_type_source: "assistant",
      read_status: "pending",
      read_attempts: 0,
    });
    for (const w of adminDb.log) expect(w.filters).toContainEqual(["eq", "user_id", USER]);
  });

  it("touches nothing for a document that isn't the user's, or when signed out", async () => {
    byId("deal_documents", "aps-1").user_id = OTHER_USER;
    expect((await readDocumentAgain("aps-1")).ok).toBe(false);
    signedIn = null;
    expect((await readDocumentAgain("waiver-1")).ok).toBe(false);
    expect(adminDb.log).toHaveLength(0);
  });
});

describe("getDealFile email notes on conditions", () => {
  const flagRow = (id: string, over: Row = {}): Row => ({
    id, user_id: USER, kind: "condition_email", deal_file_id: F1, mail_message_id: "m1", status: "open",
    title: "Email says Financing condition fulfilled. No signed Fulfillment on file yet.",
    details: { kind: "condition_fulfilled", value: "Financing condition fulfilled", quote: "The mortgage is approved." },
    created_at: "2026-12-04T15:00:00Z", ...over,
  });
  const mailRow = (id: string, over: Row = {}): Row => ({
    id, user_id: USER, from_name: "Pat Example", from_address: "pat@example.com",
    received_at: "2026-12-04T14:00:00Z", subject: "Re: 10 Example Court", ...over,
  });

  it("returns the open notes on this deal file with who sent the email and when", async () => {
    tables.assistant_flags = [
      flagRow("fl-1"),
      flagRow("fl-dismissed", { status: "dismissed" }),
      flagRow("fl-other-file", { deal_file_id: F2 }),
      flagRow("fl-other-kind", { kind: "discrepancy" }),
      flagRow("fl-other-user", { user_id: OTHER_USER }),
      flagRow("fl-bad-details", { details: { kind: "closing_date" } }),
    ];
    tables.mail_messages = [mailRow("m1"), mailRow("m-other-user", { user_id: OTHER_USER })];
    userDb = memorySupabase(tables);
    const res = await getDealFile({ transactionId: "t1" });
    expect(res.ok && res.conditionEmails).toEqual([
      {
        id: "fl-1", kind: "condition_fulfilled", value: "Financing condition fulfilled", quote: "The mortgage is approved.",
        fromName: "Pat Example", fromAddress: "pat@example.com", receivedAt: "2026-12-04T14:00:00Z", subject: "Re: 10 Example Court",
      },
    ]);
  });

  it("keeps the note when the email row is gone, with no sender", async () => {
    tables.assistant_flags = [flagRow("fl-1", { mail_message_id: null })];
    tables.mail_messages = [];
    userDb = memorySupabase(tables);
    const res = await getDealFile({ transactionId: "t1" });
    expect(res.ok && res.conditionEmails.map((f) => [f.id, f.fromName, f.receivedAt])).toEqual([["fl-1", null, null]]);
  });

  it("loads none when no condition is open, and the deal file still opens", async () => {
    tables.assistant_flags = [flagRow("fl-1")];
    tables.mail_messages = [mailRow("m1")];
    tables.deal_conditions = [cond("c-fin", { kind: "financing", label: "Financing", status: "fulfilled", satisfied_on: "2026-12-05" })];
    userDb = memorySupabase(tables);
    const res = await getDealFile({ transactionId: "t1" });
    expect(res.ok && res.conditionEmails).toEqual([]);
    expect(res.ok && res.conditionRows).toHaveLength(1);
  });

  it("a deal file with no notes table rows opens with none", async () => {
    const res = await getDealFile({ transactionId: "t1" });
    expect(res.ok && res.conditionEmails).toEqual([]);
  });
});
