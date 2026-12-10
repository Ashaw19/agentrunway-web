/**
 * runDocumentReading with an in-memory db, a fake model reader and the real
 * ledger recorder on a fake admin client. Made-up data, no network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantFlag, DealCondition } from "@agent-runway/core/types/database";
import { UNDO_EXCLUDED } from "@agent-runway/core/lib/ai-activity";
import { fakeSupabase } from "@/lib/ai/__tests__/helpers/fake-supabase";
import type { DocumentReading } from "@/lib/deals/document-reader";
import { agreementCandidates, fileHeld } from "@/lib/deals/agreement-candidates";
import { governingAgreement } from "@/lib/deals/governing-agreement";
import {
  runDocumentReading,
  type NewCondition,
  type PendingDocument,
  type ReadDocumentsDb,
  type ReadDocumentsDeps,
} from "@/lib/deals/read-documents";

const NOW = new Date("2026-03-05T15:00:00Z"); // 11:00 Atlantic, 5 Mar 2026
const USER = "00000000-0000-4000-8000-000000000001";
const FILE = "00000000-0000-4000-8000-0000000000f1";
const DEADLINE = NOW.getTime() + 240_000;

type Doc = PendingDocument & { reading: Record<string, unknown> | null };

class FakeDb implements ReadDocumentsDb {
  docs: Doc[] = [];
  conds: DealCondition[] = [];
  flags: AssistantFlag[] = [];
  side: "buyer" | "seller" | "both" = "buyer";
  readsTodayCount = 0;
  readsSinceArgs: string[] = [];
  private seq = 0;

  async pending(limit: number) {
    return this.docs
      .filter((d) => d.read_status === "pending" && d.read_attempts < 3)
      .sort((a, b) => a.received_at.localeCompare(b.received_at))
      .slice(0, limit)
      .map((d) => ({ ...d }));
  }
  async readsSince(_userId: string, sinceIso: string) {
    this.readsSinceArgs.push(sinceIso);
    return this.readsTodayCount;
  }
  async updateDocument(userId: string, id: string, patch: Record<string, unknown>, onlyIfPending: boolean) {
    const d = this.docs.find((x) => x.id === id && x.user_id === userId);
    if (!d || (onlyIfPending && d.read_status !== "pending")) return false;
    Object.assign(d, patch);
    return true;
  }
  async document(userId: string, id: string) {
    const d = this.docs.find((x) => x.id === id && x.user_id === userId);
    return d ? { deal_file_id: d.deal_file_id, doc_type: d.doc_type, doc_type_source: d.doc_type_source, file_name: d.file_name } : null;
  }
  async retypeDocument(userId: string, id: string, docType: string) {
    const d = this.docs.find((x) => x.id === id && x.user_id === userId);
    if (!d || d.doc_type_source !== "assistant") return false;
    d.doc_type = docType;
    return true;
  }
  async dealSide() {
    return this.side;
  }
  async conditions(userId: string, dealFileId: string) {
    return this.conds.filter((c) => c.user_id === userId && c.deal_file_id === dealFileId).map((c) => ({ ...c }));
  }
  async insertCondition(row: NewCondition) {
    if (this.conds.some((c) => c.deal_file_id === row.deal_file_id && c.kind === row.kind && c.label === row.label)) {
      return null;
    }
    const c: DealCondition = {
      id: `cond-${++this.seq}`,
      status: "open",
      satisfied_by_document_id: null,
      satisfied_on: null,
      alert_sent_at: null,
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      ...row,
    };
    this.conds.push(c);
    return { ...c };
  }
  async updateCondition(userId: string, id: string, patch: Partial<DealCondition>) {
    const c = this.conds.find((x) => x.id === id && x.user_id === userId);
    if (!c) throw new Error("no condition");
    Object.assign(c, patch);
    return { ...c };
  }
  async readDocumentsOnFile(userId: string, dealFileId: string, exceptId: string) {
    return this.docs
      .filter((d) => d.user_id === userId && d.deal_file_id === dealFileId && d.id !== exceptId)
      .filter((d) => d.read_status === "read" || ((d.read_status === "pending" || d.read_status === "failed") && d.reading !== null))
      .sort((a, b) => a.received_at.localeCompare(b.received_at))
      .map((d) => ({
        id: d.id,
        read_status: d.read_status,
        doc_type: d.doc_type,
        doc_type_source: d.doc_type_source,
        doc_date: d.doc_date,
        received_at: d.received_at,
        reading: d.reading,
      }));
  }
  addresses: Record<string, string> = {};
  async findFlag(userId: string, kind: string, title: string) {
    const f = this.flags.find((x) => x.user_id === userId && x.kind === kind && x.title === title);
    return f ? { ...f } : null;
  }
  async updateFlag(userId: string, id: string, patch: Partial<AssistantFlag>) {
    const f = this.flags.find((x) => x.id === id && x.user_id === userId)!;
    Object.assign(f, patch);
    return { ...f };
  }
  async dealAddress(_userId: string, dealFileId: string) {
    return this.addresses[dealFileId] ?? null;
  }
  async openFlags(userId: string, kind: string, dealFileIds: string[]) {
    return this.flags
      .filter((f) => f.user_id === userId && f.kind === kind && f.status === "open" && dealFileIds.includes(f.deal_file_id ?? ""))
      .map((f) => ({ ...f }));
  }
  async insertFlag(row: Omit<AssistantFlag, "id" | "status" | "created_at" | "updated_at">) {
    if (this.flags.some((f) => f.user_id === row.user_id && f.kind === row.kind && f.title === row.title)) return null;
    const f: AssistantFlag = { id: `flag-${++this.seq}`, status: "open", created_at: "", updated_at: "", ...row };
    this.flags.push(f);
    return f;
  }
}

function doc(id: string, over: Partial<Doc> = {}): Doc {
  return {
    id,
    user_id: USER,
    deal_file_id: FILE,
    doc_type: "other",
    doc_type_source: "assistant",
    file_name: `${id}.pdf`,
    storage_path: `${USER}/${FILE}/${id}.pdf`,
    mime_type: "application/pdf",
    size_bytes: 1000,
    read_status: "pending",
    read_attempts: 0,
    read_at: null,
    summary: null,
    doc_date: null,
    received_at: "2026-03-01T12:00:00Z",
    reading: null,
    ...over,
  };
}

function reading(over: Partial<DocumentReading>): DocumentReading {
  return {
    docType: "other",
    summary: "A document.",
    docDate: null,
    acceptanceDate: null,
    coSigned: false,
    conditions: [],
    satisfies: [],
    changes: [],
    ...over,
  };
}

const APS = reading({
  docType: "aps",
  summary: "Agreement of Purchase and Sale for 10 Example Court, $400,000.",
  docDate: "2026-03-01",
  acceptanceDate: "2026-03-01",
  coSigned: true,
  conditions: [
    {
      kind: "inspection",
      label: "Home inspection",
      benefits: "buyer",
      deadline: "2026-03-10",
      deadlineText: "on or before March 10, 2026",
      clauseQuote: "This offer is conditional upon a home inspection satisfactory to the Buyer.",
    },
    {
      kind: "financing",
      label: "Financing",
      benefits: "buyer",
      deadline: "2026-03-12",
      deadlineText: "on or before March 12, 2026",
      clauseQuote: "This offer is conditional upon the Buyer obtaining financing.",
    },
  ],
});

const WAIVER = reading({
  docType: "fulfillment_waiver",
  summary: "Fulfillment of the home inspection condition.",
  docDate: "2026-03-08",
  satisfies: [{ kind: "inspection", label: null, outcome: "fulfilled" }],
});

let db: FakeDb;
let ledger: ReturnType<typeof fakeSupabase>;
let readings: Map<string, DocumentReading | Error>;
let read: ReturnType<typeof vi.fn>;
let download: ReturnType<typeof vi.fn>;

function deps(): ReadDocumentsDeps {
  return {
    admin: ledger.client,
    db,
    read: read as unknown as ReadDocumentsDeps["read"],
    download: download as unknown as ReadDocumentsDeps["download"],
    now: () => NOW,
  };
}

/** The ai_run_writes rows the ledger recorder inserted. */
function ledgerRows(): Record<string, unknown>[] {
  return ledger.writes.filter((w) => w.table === "ai_run_writes").flatMap((w) => w.payload as Record<string, unknown>[]);
}

beforeEach(() => {
  db = new FakeDb();
  ledger = fakeSupabase({ ai_runs: [] });
  readings = new Map();
  download = vi.fn(async (path: string) => new TextEncoder().encode(path));
  read = vi.fn(async (input: { fileName: string }) => {
    const r = readings.get(input.fileName);
    if (!r) throw new Error("no reading");
    if (r instanceof Error) throw r;
    return { reading: r, model: "test-model" };
  });
});

describe("runDocumentReading", () => {
  it("(a) reads a pending APS: two conditions, the document read, all in the ledger", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res).toEqual({ read: 1, failed: 0, skipped: 0, conditions: 2, capped: 0 });
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ mimeType: "application/pdf", side: "buyer", userId: USER }));
    expect(db.conds.map((c) => [c.kind, c.label, c.deadline, c.status, c.source_document_id])).toEqual([
      ["inspection", "Home inspection", "2026-03-10", "open", "aps-1"],
      ["financing", "Financing", "2026-03-12", "open", "aps-1"],
    ]);
    const d = db.docs[0]!;
    expect(d).toMatchObject({
      read_status: "read",
      read_attempts: 1,
      read_at: NOW.toISOString(),
      summary: APS.summary,
      doc_date: "2026-03-01",
      doc_type: "aps",
    });
    expect(d.reading).toEqual(APS);

    const rows = ledgerRows();
    expect(rows.map((r) => [r.table_name, r.action])).toEqual([
      ["deal_documents", "update"],
      ["deal_conditions", "insert"],
      ["deal_conditions", "insert"],
    ]);
    expect(rows[0]).toMatchObject({
      tool_call_id: "doc:aps-1:reading",
      before_image: expect.objectContaining({ read_status: "pending", doc_type: "other" }),
      after_image: expect.objectContaining({ read_status: "read", doc_type: "aps" }),
    });
    expect(rows[1]!.irreversible_reason).toBe(UNDO_EXCLUDED.deal_conditions);
  });

  it("(b) reading the same APS again keeps two conditions and their status", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    db.conds[0]!.status = "fulfilled";
    db.conds[0]!.alert_sent_at = "2026-03-09T12:00:00Z";
    Object.assign(db.docs[0]!, { read_status: "pending" });

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res.read).toBe(1);
    expect(res.conditions).toBe(0);
    expect(db.conds).toHaveLength(2);
    expect(db.conds[0]).toMatchObject({ status: "fulfilled", alert_sent_at: "2026-03-09T12:00:00Z" });
  });

  it("an APS re-read with a new deadline updates it and clears alert_sent_at, keeping the status", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    db.conds[0]!.alert_sent_at = "2026-03-09T12:00:00Z";
    Object.assign(db.docs[0]!, { read_status: "pending" });
    const moved = structuredClone(APS);
    moved.conditions[0]!.deadline = "2026-03-11";
    readings.set("aps-1.pdf", moved);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds[0]).toMatchObject({ deadline: "2026-03-11", alert_sent_at: null, status: "open" });
    expect(db.conds[1]!.deadline).toBe("2026-03-12");
  });

  it("(c) a waiver read before the APS closes the inspection condition once the APS is read", async () => {
    db.docs.push(doc("waiver-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T11:00:00Z" }));
    readings.set("waiver-1.pdf", WAIVER);
    readings.set("aps-1.pdf", APS);

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res.read).toBe(2);
    const insp = db.conds.find((c) => c.kind === "inspection")!;
    expect(insp).toMatchObject({ status: "fulfilled", satisfied_by_document_id: "waiver-1", satisfied_on: "2026-03-08" });
    expect(db.conds.find((c) => c.kind === "financing")!.status).toBe("open");
  });

  it("a waiver read after the APS closes the matching open condition; label matches ignore case", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("waiver-1", { received_at: "2026-03-01T11:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set(
      "waiver-1.pdf",
      reading({ docType: "fulfillment_waiver", docDate: null, satisfies: [{ kind: "financing", label: "FINANCING", outcome: "waived" }] }),
    );

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "financing")).toMatchObject({
      status: "waived",
      satisfied_by_document_id: "waiver-1",
      satisfied_on: "2026-03-05",
    });
    expect(db.conds.find((c) => c.kind === "inspection")!.status).toBe("open");
    const waiverRows = ledgerRows().filter((r) => r.tool_call_id === "doc:waiver-1:reading");
    expect(waiverRows.map((r) => [r.table_name, r.action])).toEqual([
      ["deal_documents", "update"],
      ["deal_conditions", "update"],
    ]);
  });

  it("(d) a type the agent chose stays, and decides what the read does: an offer writes no conditions", async () => {
    db.docs.push(doc("aps-1", { doc_type: "offer", doc_type_source: "user" }));
    readings.set("aps-1.pdf", APS);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.docs[0]!.doc_type).toBe("offer");
    expect(db.docs[0]!.read_status).toBe("read");
    expect(db.docs[0]!.summary).toBe(APS.summary);
    expect(db.conds).toHaveLength(0);
  });

  it("a document the agent typed as an APS writes the conditions the model read", async () => {
    db.docs.push(doc("aps-1", { doc_type: "aps", doc_type_source: "user" }));
    readings.set("aps-1.pdf", { ...APS, docType: "offer" });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.docs[0]!.doc_type).toBe("aps");
    expect(db.conds).toHaveLength(2);
  });

  it("a document the agent typed as other, read as a waiver, closes nothing", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("note-1", { received_at: "2026-03-01T11:00:00Z", doc_type: "other", doc_type_source: "user" }));
    readings.set("aps-1.pdf", APS);
    readings.set("note-1.pdf", WAIVER);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.docs[1]).toMatchObject({ doc_type: "other", read_status: "read" });
    expect(db.conds.every((c) => c.status === "open")).toBe(true);
  });

  it("a stored waiver reading on a document the agent typed as other closes nothing when the APS is read", async () => {
    db.docs.push(doc("note-1", { received_at: "2026-03-01T10:00:00Z", doc_type: "other", doc_type_source: "user" }));
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T11:00:00Z" }));
    readings.set("note-1.pdf", WAIVER);
    readings.set("aps-1.pdf", APS);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds).toHaveLength(2);
    expect(db.conds.every((c) => c.status === "open")).toBe(true);
  });

  it("a document the agent typed as an amendment, read as an APS, takes the amendment path", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-02T10:00:00Z", doc_type: "amendment", doc_type_source: "user" }));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });
    readings.set(
      "amend-1.pdf",
      reading({
        docType: "aps",
        docDate: "2026-03-02",
        coSigned: true,
        conditions: [{ ...APS.conditions[1]!, label: "Mortgage", deadline: "2026-03-30" }],
        changes: [
          { kind: "inspection", label: "Home inspection", field: "deadline", from: "2026-03-10", to: "2026-03-14", quote: "Extended to March 14." },
        ],
      }),
    );

    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });

    expect(db.docs[1]!.doc_type).toBe("amendment");
    // Its change is applied, with its flag.
    expect(db.conds.find((c) => c.kind === "inspection")!.deadline).toBe("2026-03-14");
    expect(db.flags).toHaveLength(1);
    // Its condition matches by label only (an amendment adds), never the APS's financing row by kind alone.
    expect(db.conds.find((c) => c.label === "Financing")!.deadline).toBe("2026-03-12");
    expect(db.conds.find((c) => c.label === "Mortgage")).toMatchObject({ source_document_id: "amend-1", deadline: "2026-03-30" });
  });

  it("a stored amendment the agent typed as such re-applies when the APS is read, though the model read it as other", async () => {
    db.docs.push(doc("amend-1", { received_at: "2026-03-01T10:00:00Z", doc_type: "amendment", doc_type_source: "user" }));
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T11:00:00Z" }));
    readings.set("amend-1.pdf", {
      ...reading({ docType: "other", docDate: "2026-03-02", coSigned: true }),
      changes: [
        { kind: "inspection", label: "Home inspection", field: "deadline", from: "2026-03-10", to: "2026-03-14", quote: "Extended." },
      ],
    });
    readings.set("aps-1.pdf", APS);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "inspection")!.deadline).toBe("2026-03-14");
  });

  it("(e) a Word document is skipped without a model call", async () => {
    db.docs.push(
      doc("word-1", {
        file_name: "notes.docx",
        mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
    );

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res).toMatchObject({ read: 0, skipped: 1 });
    expect(read).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(db.docs[0]).toMatchObject({ read_status: "skipped", read_at: NOW.toISOString() });
  });

  it("reads an upper-case MIME; skips images over 5 MB and PDFs over 20 MB", async () => {
    db.docs.push(doc("photo-ok", { mime_type: "IMAGE/JPEG", file_name: "photo-ok.jpg", size_bytes: 4 * 1024 * 1024 }));
    db.docs.push(doc("photo-big", { mime_type: "image/png", size_bytes: 5 * 1024 * 1024 + 1 }));
    db.docs.push(doc("pdf-big", { size_bytes: 20 * 1024 * 1024 + 1 }));
    readings.set("photo-ok.jpg", reading({ docType: "other" }));

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res).toMatchObject({ read: 1, skipped: 2 });
    expect(db.docs.map((d) => d.read_status)).toEqual(["read", "skipped", "skipped"]);
  });

  it("(f) a read that throws three times across three runs ends failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.docs.push(doc("bad-1"));
    readings.set("bad-1.pdf", new Error("model down"));

    const runs = [];
    for (let i = 0; i < 4; i++) runs.push(await runDocumentReading(deps(), { deadlineMs: DEADLINE }));

    expect(runs.map((r) => r.failed)).toEqual([1, 1, 1, 0]);
    expect(read).toHaveBeenCalledTimes(3);
    expect(db.docs[0]).toMatchObject({ read_status: "failed", read_attempts: 3 });
    vi.mocked(console.warn).mockRestore();
  });

  it("(g) an amendment moves the inspection deadline, clears alert_sent_at and raises one flag", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-02T10:00:00Z", file_name: "amend-1.pdf" }));
    readings.set("aps-1.pdf", APS);
    const amendment = reading({
      docType: "amendment",
      docDate: "2026-03-04",
      coSigned: true,
      changes: [
        {
          kind: "inspection",
          label: "Home inspection",
          field: "deadline",
          from: "2026-03-10",
          to: "2026-03-14",
          quote: "The home inspection condition is extended to March 14, 2026.",
        },
      ],
    });
    readings.set("amend-1.pdf", amendment);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });
    db.conds[0]!.alert_sent_at = "2026-03-04T12:00:00Z";

    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });

    expect(db.conds.find((c) => c.kind === "inspection")).toMatchObject({ deadline: "2026-03-14", alert_sent_at: null });
    expect(db.flags).toHaveLength(1);
    expect(db.flags[0]).toMatchObject({
      kind: "document_change",
      deal_file_id: FILE,
      mail_message_id: null,
      title: "Home inspection deadline moved from 10 Mar 2026 to 14 Mar 2026 on amend-1.pdf",
      details: {
        documentId: "amend-1",
        fileName: "amend-1.pdf",
        quote: "The home inspection condition is extended to March 14, 2026.",
      },
    });
    const amendRows = ledgerRows().filter((r) => r.tool_call_id === "doc:amend-1:reading");
    expect(amendRows.map((r) => r.table_name)).toEqual(["deal_documents", "deal_conditions", "assistant_flags"]);

    // Read again: the deadline already matches, so no second flag.
    Object.assign(db.docs[1]!, { read_status: "pending" });
    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });
    expect(db.flags).toHaveLength(1);
  });

  it("an amendment listing the moved condition in both changes and conditions raises one flag", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-02T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set(
      "amend-1.pdf",
      reading({
        docType: "amendment",
        docDate: "2026-03-04",
        coSigned: true,
        conditions: [{ ...APS.conditions[0]!, deadline: "2026-03-14", deadlineText: "on or before March 14, 2026" }],
        changes: [
          { kind: "inspection", label: "Home inspection", field: "deadline", from: "2026-03-10", to: "2026-03-14", quote: "Extended to March 14." },
        ],
      }),
    );

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.flags).toHaveLength(1);
    expect(db.flags[0]!.title).toBe("Home inspection deadline moved from 10 Mar 2026 to 14 Mar 2026 on amend-1.pdf");
    expect(db.conds).toHaveLength(2);
    expect(db.conds[0]).toMatchObject({ deadline: "2026-03-14", deadline_text: "on or before March 14, 2026" });
  });

  it("a condition whose label differs only in case updates the existing row", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[0]!, { read_status: "pending" });
    const recased = structuredClone(APS);
    recased.conditions[0]!.label = "HOME INSPECTION";
    recased.conditions[0]!.deadline = "2026-03-11";
    readings.set("aps-1.pdf", recased);

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res.conditions).toBe(0);
    expect(db.conds).toHaveLength(2);
    expect(db.conds[0]).toMatchObject({ label: "Home inspection", deadline: "2026-03-11" });
  });

  it("a type the agent picks while the model reads stays theirs, and decides what the read does", async () => {
    db.docs.push(doc("aps-1", { doc_type: "other", doc_type_source: "assistant" }));
    read.mockImplementationOnce(async () => {
      Object.assign(db.docs[0]!, { doc_type: "offer", doc_type_source: "user" });
      return { reading: APS, model: "test-model" };
    });

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res.read).toBe(1);
    expect(db.docs[0]).toMatchObject({ doc_type: "offer", doc_type_source: "user", read_status: "read", summary: APS.summary });
    // An offer now: it writes no conditions, and its signed reading is flagged.
    expect(db.conds).toHaveLength(0);
    expect(db.flags.map((f) => f.title)).toEqual([
      "aps-1.pdf looks like an accepted offer. If it's the agreement, change its type to Agreement of Purchase and Sale.",
    ]);
    expect(ledgerRows()[0]!.after_image).toMatchObject({ doc_type: "other", read_status: "read" });
  });

  it("a reading of other never retypes a document", async () => {
    db.docs.push(doc("aps-1", { doc_type: "aps", doc_type_source: "assistant" }));
    readings.set("aps-1.pdf", reading({ docType: "other" }));

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res.read).toBe(1);
    expect(db.docs[0]).toMatchObject({ doc_type: "aps", read_status: "read" });
  });

  it("(h) at the daily cap nothing is read and the document waits", async () => {
    db.readsTodayCount = 60;
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res).toEqual({ read: 0, failed: 0, skipped: 0, conditions: 0, capped: 1 });
    expect(read).not.toHaveBeenCalled();
    expect(db.docs[0]!.read_status).toBe("pending");
    // Counted from the start of the Atlantic day (AST, UTC-4).
    expect(db.readsSinceArgs[0]).toBe("2026-03-05T04:00:00.000Z");
  });

  it("counts reads made in this run toward the cap", async () => {
    db.readsTodayCount = 59;
    db.docs.push(doc("a", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("b", { received_at: "2026-03-01T11:00:00Z" }));
    readings.set("a.pdf", reading({}));
    readings.set("b.pdf", reading({}));

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res).toMatchObject({ read: 1, capped: 1 });
  });

  it("reads at most `batch` documents, oldest first, and stops past the deadline", async () => {
    for (const [i, id] of ["d1", "d2", "d3", "d4"].entries()) {
      db.docs.push(doc(id, { received_at: `2026-03-0${i + 1}T10:00:00Z` }));
      readings.set(`${id}.pdf`, reading({}));
    }
    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(res.read).toBe(3);
    expect(db.docs.map((d) => d.read_status)).toEqual(["read", "read", "read", "pending"]);

    const late = await runDocumentReading(deps(), { deadlineMs: NOW.getTime() - 1 });
    expect(late.read).toBe(0);
    expect(db.docs[3]!.read_status).toBe("pending");
  });

  it("never throws when a document's conditions fail to save; the document is retried", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    db.insertCondition = async () => {
      throw new Error("db down");
    };

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res).toMatchObject({ read: 0, failed: 1 });
    expect(db.docs[0]).toMatchObject({ read_status: "pending", read_attempts: 1 });
    vi.mocked(console.warn).mockRestore();
  });

  // ── Amendments read before the APS ──

  const amendment = (to: string, docDate: string | null, label: string | null = "Home inspection") =>
    reading({
      docType: "amendment",
      docDate,
      coSigned: true,
      changes: [{ kind: "inspection", label, field: "deadline", from: "2026-03-10", to, quote: `Extended to ${to}.` }],
    });

  it("an amendment read before the APS still moves the APS's deadline, with no flag", async () => {
    db.docs.push(doc("amend-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T11:00:00Z" }));
    readings.set("amend-1.pdf", amendment("2026-03-14", "2026-03-04"));
    readings.set("aps-1.pdf", APS);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "inspection")).toMatchObject({ deadline: "2026-03-14", alert_sent_at: null });
    expect(db.conds.find((c) => c.kind === "financing")!.deadline).toBe("2026-03-12");
    expect(db.flags).toHaveLength(0);
  });

  it("amendments re-apply oldest document date first, so the latest wins", async () => {
    // Received newest first: the later amendment (6 Mar) arrived before the earlier one (4 Mar).
    db.docs.push(doc("amend-late", { received_at: "2026-03-01T09:00:00Z" }));
    db.docs.push(doc("amend-early", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T11:00:00Z" }));
    readings.set("amend-late.pdf", amendment("2026-03-20", "2026-03-06"));
    readings.set("amend-early.pdf", amendment("2026-03-14", "2026-03-04"));
    readings.set("aps-1.pdf", APS);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "inspection")!.deadline).toBe("2026-03-20");
    expect(db.flags).toHaveLength(0);
  });

  it("an APS read again after an amendment keeps the amended deadline and its sent alert", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-02T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set("amend-1.pdf", amendment("2026-03-14", "2026-03-04"));
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(db.flags).toHaveLength(1);
    const insp = db.conds.find((c) => c.kind === "inspection")!;
    insp.alert_sent_at = "2026-03-13T12:00:00Z";
    Object.assign(db.docs[0]!, { read_status: "pending", read_attempts: 0 });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "inspection")).toMatchObject({
      deadline: "2026-03-14",
      alert_sent_at: "2026-03-13T12:00:00Z",
    });
    expect(db.flags).toHaveLength(1);
  });

  // ── Matching by kind alone ──

  it("an APS re-read with a different label for the only condition of its kind updates that row", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[0]!, { read_status: "pending" });
    const relabelled = structuredClone(APS);
    relabelled.conditions[0]!.label = "Inspection";
    relabelled.conditions[0]!.deadline = "2026-03-11";
    readings.set("aps-1.pdf", relabelled);

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res.conditions).toBe(0);
    expect(db.conds).toHaveLength(2);
    expect(db.conds[0]).toMatchObject({ kind: "inspection", label: "Home inspection", deadline: "2026-03-11" });
  });

  it("two conditions of the same kind are never matched by kind alone", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[0]!, { read_status: "pending" });
    const two = structuredClone(APS);
    two.conditions[0]!.label = "Inspection";
    two.conditions.push({ ...two.conditions[0]!, label: "Pest inspection" });
    readings.set("aps-1.pdf", two);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.filter((c) => c.kind === "inspection").map((c) => c.label)).toEqual([
      "Home inspection",
      "Inspection",
      "Pest inspection",
    ]);
  });

  // ── Time left in the run ──

  it("does not start a read with less than 90 seconds left", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);

    const res = await runDocumentReading(deps(), { deadlineMs: NOW.getTime() + 89_000 });

    expect(res).toEqual({ read: 0, failed: 0, skipped: 0, conditions: 0, capped: 0 });
    expect(read).not.toHaveBeenCalled();
    expect(db.docs[0]).toMatchObject({ read_status: "pending", read_attempts: 0 });
  });

  it("a read cut off by the deadline counts as an attempt when it started with a minute or more left", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.docs.push(doc("slow-1"));
    let clock = NOW.getTime();
    read.mockImplementationOnce(async () => {
      clock = NOW.getTime() + 120_000;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });

    const res = await runDocumentReading(
      { ...deps(), now: () => new Date(clock) },
      { deadlineMs: NOW.getTime() + 100_000 },
    );

    expect(res.failed).toBe(1);
    expect(db.docs[0]).toMatchObject({ read_status: "pending", read_attempts: 1 });
    vi.mocked(console.warn).mockRestore();
  });

  // ── The governing agreement ──

  /** A later signed APS: accepted 5 Mar, financing only, with a new deadline. */
  const APS_B = reading({
    docType: "aps",
    summary: "Agreement of Purchase and Sale for 10 Example Court, $395,000.",
    docDate: "2026-03-05",
    acceptanceDate: "2026-03-05",
    coSigned: true,
    conditions: [{ ...APS.conditions[1]!, deadline: "2026-03-15", deadlineText: "on or before March 15, 2026" }],
  });

  /** An unsigned counter-offer: later date, other conditions. */
  const DRAFT = reading({
    docType: "aps",
    summary: "Counter-offer for 10 Example Court, $410,000, not signed by the seller.",
    docDate: "2026-03-06",
    acceptanceDate: "2026-03-06",
    coSigned: false,
    conditions: [
      { ...APS.conditions[0]!, deadline: "2026-03-20" },
      { ...APS.conditions[1]!, kind: "survey", label: "Survey", deadline: "2026-03-21" },
    ],
  });

  const condRows = () => db.conds.map((c) => [c.kind, c.status, c.source_document_id, c.deadline]);

  it("a signed APS then an unsigned draft read later: the conditions stay, the draft writes none", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("draft-1", { received_at: "2026-03-06T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set("draft-1.pdf", DRAFT);

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res).toMatchObject({ read: 2, conditions: 2 });
    expect(condRows()).toEqual([
      ["inspection", "open", "aps-1", "2026-03-10"],
      ["financing", "open", "aps-1", "2026-03-12"],
    ]);
    const draftRows = ledgerRows().filter((r) => r.tool_call_id === "doc:draft-1:reading");
    // No condition writes; its acceptance date without both signatures is flagged.
    expect(draftRows.map((r) => r.table_name)).toEqual(["deal_documents", "assistant_flags"]);
    expect(db.flags.map((f) => f.title)).toEqual(["draft-1.pdf looks accepted but wasn't read as signed by both sides. Check it."]);
  });

  it("an unsigned draft read before the signed APS: only the signed one writes", async () => {
    db.docs.push(doc("draft-1", { received_at: "2026-03-01T09:00:00Z" }));
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    readings.set("draft-1.pdf", DRAFT);
    readings.set("aps-1.pdf", APS);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(condRows()).toEqual([
      ["inspection", "open", "aps-1", "2026-03-10"],
      ["financing", "open", "aps-1", "2026-03-12"],
    ]);
  });

  it("with only an unsigned APS on file no condition is written", async () => {
    db.docs.push(doc("draft-1"));
    readings.set("draft-1.pdf", DRAFT);

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res).toMatchObject({ read: 1, conditions: 0 });
    expect(db.conds).toHaveLength(0);
    expect(db.docs[0]).toMatchObject({ read_status: "read", doc_type: "aps" });
  });

  it("a later signed APS governs: a condition it drops is replaced, one it repeats is carried", async () => {
    db.docs.push(doc("aps-a", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    readings.set("aps-a.pdf", APS);
    readings.set("aps-b.pdf", APS_B);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });
    db.conds.find((c) => c.kind === "financing")!.alert_sent_at = "2026-03-04T12:00:00Z";

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });

    expect(res).toMatchObject({ read: 1, conditions: 0 });
    expect(db.conds).toHaveLength(2);
    expect(condRows()).toEqual([
      ["inspection", "replaced", "aps-a", "2026-03-10"],
      ["financing", "open", "aps-b", "2026-03-15"],
    ]);
    expect(db.conds.find((c) => c.kind === "financing")).toMatchObject({
      alert_sent_at: null,
      deadline_text: "on or before March 15, 2026",
    });
    const rows = ledgerRows().filter((r) => r.tool_call_id === "doc:aps-b:reading");
    expect(rows.map((r) => [r.table_name, r.action])).toEqual([
      ["deal_documents", "update"],
      ["deal_conditions", "update"],
      ["deal_conditions", "update"],
    ]);
    expect(rows[2]).toMatchObject({
      before_image: expect.objectContaining({ kind: "inspection", status: "open" }),
      after_image: expect.objectContaining({ kind: "inspection", status: "replaced" }),
    });
  });

  it("the earlier signed APS read after the later one changes nothing", async () => {
    db.docs.push(doc("aps-b", { received_at: "2026-03-01T09:00:00Z" }));
    db.docs.push(doc("aps-a", { received_at: "2026-03-01T10:00:00Z" }));
    readings.set("aps-b.pdf", APS_B);
    readings.set("aps-a.pdf", APS);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(condRows()).toEqual([["financing", "open", "aps-b", "2026-03-15"]]);
  });

  it("a condition fulfilled under the old agreement and repeated stays fulfilled; one dropped is replaced", async () => {
    db.docs.push(doc("aps-a", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("waiver-1", { received_at: "2026-03-03T10:00:00Z" }));
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    readings.set("aps-a.pdf", APS);
    readings.set(
      "waiver-1.pdf",
      reading({
        docType: "fulfillment_waiver",
        docDate: "2026-03-03",
        satisfies: [
          { kind: "financing", label: null, outcome: "fulfilled" },
          { kind: "inspection", label: null, outcome: "waived" },
        ],
      }),
    );
    readings.set("aps-b.pdf", APS_B);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "financing")).toMatchObject({
      status: "fulfilled",
      source_document_id: "aps-b",
      satisfied_by_document_id: "waiver-1",
      satisfied_on: "2026-03-03",
    });
    expect(db.conds.find((c) => c.kind === "inspection")).toMatchObject({ status: "replaced", source_document_id: "aps-a" });
  });

  it("an amendment dated before the governing agreement's acceptance moves nothing", async () => {
    db.docs.push(doc("aps-a", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-06T10:00:00Z" }));
    readings.set("aps-a.pdf", APS);
    readings.set("aps-b.pdf", APS_B);
    readings.set(
      "amend-1.pdf",
      reading({
        docType: "amendment",
        docDate: "2026-03-03",
        coSigned: true,
        conditions: [{ ...APS.conditions[0]!, kind: "water", label: "Water test", deadline: "2026-03-18" }],
        changes: [{ kind: "financing", label: null, field: "deadline", from: "2026-03-12", to: "2026-03-25", quote: "Extended." }],
      }),
    );

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(condRows()).toEqual([
      ["inspection", "replaced", "aps-a", "2026-03-10"],
      ["financing", "open", "aps-b", "2026-03-15"],
    ]);
    expect(db.flags).toHaveLength(0);
  });

  it("an amendment to the old agreement read before the new one: the new one's deadline wins", async () => {
    db.docs.push(doc("aps-a", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-03T10:00:00Z" }));
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    readings.set("aps-a.pdf", APS);
    readings.set(
      "amend-1.pdf",
      reading({
        docType: "amendment",
        docDate: "2026-03-03",
        coSigned: true,
        changes: [{ kind: "financing", label: null, field: "deadline", from: "2026-03-12", to: "2026-03-25", quote: "Extended." }],
      }),
    );
    readings.set("aps-b.pdf", APS_B);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 2 });
    expect(db.conds.find((c) => c.kind === "financing")!.deadline).toBe("2026-03-25");
    expect(db.flags).toHaveLength(1);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(db.conds.find((c) => c.kind === "financing")).toMatchObject({ deadline: "2026-03-15", source_document_id: "aps-b" });
  });

  it("an amendment that isn't co-signed moves nothing and adds nothing", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-02T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set(
      "amend-1.pdf",
      reading({
        docType: "amendment",
        docDate: "2026-03-04",
        coSigned: false,
        conditions: [{ ...APS.conditions[0]!, kind: "water", label: "Water test", deadline: "2026-03-18" }],
        changes: [{ kind: "inspection", label: null, field: "deadline", from: "2026-03-10", to: "2026-03-14", quote: "Extended." }],
      }),
    );

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(condRows()).toEqual([
      ["inspection", "open", "aps-1", "2026-03-10"],
      ["financing", "open", "aps-1", "2026-03-12"],
    ]);
    expect(db.flags).toHaveLength(0);
  });

  it("an older amendment read after a newer one leaves the newer deadline and raises no flag", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-late", { received_at: "2026-03-02T10:00:00Z" }));
    db.docs.push(doc("amend-early", { received_at: "2026-03-03T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set("amend-late.pdf", amendment("2026-03-20", "2026-03-06"));
    readings.set("amend-early.pdf", amendment("2026-03-14", "2026-03-04"));
    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 2 });
    expect(db.flags).toHaveLength(1);
    db.conds.find((c) => c.kind === "inspection")!.alert_sent_at = "2026-03-05T12:00:00Z";

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "inspection")).toMatchObject({
      deadline: "2026-03-20",
      alert_sent_at: "2026-03-05T12:00:00Z",
    });
    expect(db.flags).toHaveLength(1);
    const rows = ledgerRows().filter((r) => r.tool_call_id === "doc:amend-early:reading");
    expect(rows.map((r) => r.table_name)).toEqual(["deal_documents"]);
  });

  it("a former APS the agent retypes as an offer stops governing: its conditions are replaced, not deleted", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[0]!, { doc_type: "offer", doc_type_source: "user", read_status: "pending", read_attempts: 0 });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(condRows()).toEqual([
      ["inspection", "replaced", "aps-1", "2026-03-10"],
      ["financing", "replaced", "aps-1", "2026-03-12"],
    ]);
  });

  it("a condition already replaced is left alone, and a read that changes nothing writes no condition", async () => {
    db.docs.push(doc("aps-a", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    db.docs.push(doc("draft-1", { received_at: "2026-03-06T10:00:00Z" }));
    readings.set("aps-a.pdf", APS);
    readings.set("aps-b.pdf", APS_B);
    readings.set("draft-1.pdf", DRAFT);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 2 });
    const before = structuredClone(db.conds);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds).toEqual(before);
    const rows = ledgerRows().filter((r) => r.tool_call_id === "doc:draft-1:reading");
    expect(rows.map((r) => r.table_name).filter((t) => t === "deal_conditions")).toEqual([]);
  });

  it("conditions replaced while no signed agreement was on file come back, closed again by their waivers in one update", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("waiver-1", { received_at: "2026-03-02T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set("waiver-1.pdf", WAIVER);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    db.conds.find((c) => c.kind === "financing")!.alert_sent_at = "2026-03-04T12:00:00Z";
    // The agent calls it an offer: no signed agreement on file.
    Object.assign(db.docs[0]!, { doc_type: "offer", doc_type_source: "user", read_status: "pending", read_attempts: 0 });
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(db.conds.map((c) => c.status)).toEqual(["replaced", "replaced"]);

    // And back to an APS.
    Object.assign(db.docs[0]!, { doc_type: "aps", read_status: "pending", read_attempts: 0 });
    const since = ledgerFrom();
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds).toHaveLength(2);
    expect(db.conds.find((c) => c.kind === "inspection")).toMatchObject({
      status: "fulfilled",
      source_document_id: "aps-1",
      satisfied_by_document_id: "waiver-1",
      satisfied_on: "2026-03-08",
    });
    expect(db.conds.find((c) => c.kind === "financing")).toMatchObject({
      status: "open",
      source_document_id: "aps-1",
      satisfied_by_document_id: null,
      // Same deadline, so the alert already sent isn't sent again.
      alert_sent_at: "2026-03-04T12:00:00Z",
    });
    // Each row comes back in one update, the inspection already closed by its waiver.
    const updates = since().filter((r) => r.table_name === "deal_conditions");
    expect(updates.map((r) => r.action)).toEqual(["update", "update"]);
    expect(new Set(updates.map((r) => r.row_id)).size).toBe(2);
  });

  // ── Re-reads (00206 re-queues every APS and amendment) ──

  /** The ledger rows written from here on. */
  const ledgerFrom = () => {
    const n = ledgerRows().length;
    return () => ledgerRows().slice(n);
  };

  it.each([
    ["APS first", "2026-03-01T10:00:00Z", "2026-03-02T10:00:00Z"],
    ["amendment first", "2026-03-02T10:00:00Z", "2026-03-01T10:00:00Z"],
  ])("re-reading an APS and its amendment (%s) never reverts the deadline, resends the alert or replaces", async (_o, apsAt, amendAt) => {
    db.docs.push(doc("aps-1", { received_at: apsAt }));
    db.docs.push(doc("amend-1", { received_at: amendAt }));
    readings.set("aps-1.pdf", APS);
    readings.set("amend-1.pdf", amendment("2026-03-14", "2026-03-04"));
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(db.conds.find((c) => c.kind === "inspection")!.deadline).toBe("2026-03-14");
    const flags = db.flags.length;
    for (const c of db.conds) c.alert_sent_at = "2026-03-05T12:00:00Z";
    const before = structuredClone(db.conds);
    // Stored before 00206: the readings have no coSigned yet.
    for (const d of db.docs) {
      const { coSigned: _c, ...older } = d.reading as Record<string, unknown>;
      Object.assign(d, { reading: older, read_status: "pending", read_attempts: 0 });
    }
    const since = ledgerFrom();

    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });
    expect(db.conds).toEqual(before);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });
    expect(db.conds).toEqual(before);

    expect(db.docs.map((d) => d.read_status)).toEqual(["read", "read"]);
    expect(db.flags).toHaveLength(flags);
    expect(since().map((r) => r.table_name)).toEqual(["deal_documents", "deal_documents"]);
  });

  it("an amendment whose re-read failed still counts with its stored reading", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-02T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set("amend-1.pdf", amendment("2026-03-14", "2026-03-04"));
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[1]!, { read_status: "failed", read_attempts: 3 });
    Object.assign(db.docs[0]!, { read_status: "pending", read_attempts: 0 });
    const since = ledgerFrom();

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "inspection")).toMatchObject({ deadline: "2026-03-14", status: "open" });
    expect(since().map((r) => r.table_name)).toEqual(["deal_documents"]);
  });

  // ── One write per condition ──

  it.each([
    ["with a change", true],
    ["without a change", false],
  ])("a second read of a file whose amendment relists a condition (%s) writes nothing", async (_o, withChange) => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-02T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set(
      "amend-1.pdf",
      reading({
        docType: "amendment",
        docDate: "2026-03-04",
        coSigned: true,
        conditions: [{ ...APS.conditions[0]!, deadline: "2026-03-14", deadlineText: "on or before March 14, 2026" }],
        changes: withChange
          ? [{ kind: "inspection", label: "Home inspection", field: "deadline", from: "2026-03-10", to: "2026-03-14", quote: "Extended." }]
          : [],
      }),
    );
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(db.conds.find((c) => c.kind === "inspection")!.deadline).toBe("2026-03-14");
    db.conds.find((c) => c.kind === "inspection")!.alert_sent_at = "2026-03-13T12:00:00Z";
    const before = structuredClone(db.conds);
    const since = ledgerFrom();

    for (const id of ["aps-1", "amend-1"]) {
      Object.assign(db.docs.find((d) => d.id === id)!, { read_status: "pending", read_attempts: 0 });
      await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    }

    expect(db.conds).toEqual(before);
    expect(since().map((r) => r.table_name)).toEqual(["deal_documents", "deal_documents"]);
  });

  it("an amendment's change naming a carried row's old label still moves it", async () => {
    db.docs.push(doc("aps-a", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-06T10:00:00Z" }));
    readings.set("aps-a.pdf", APS);
    const relabelled = structuredClone(APS_B);
    relabelled.conditions.push({ ...APS.conditions[0]!, label: "Inspection", deadline: "2026-03-16" });
    readings.set("aps-b.pdf", relabelled);
    readings.set("amend-1.pdf", amendment("2026-03-20", "2026-03-06", "Home inspection"));

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "inspection")).toMatchObject({
      label: "Home inspection",
      source_document_id: "aps-b",
      deadline: "2026-03-20",
      status: "open",
    });
    expect(db.flags).toHaveLength(1);
  });

  it("a waiver dated before the governing acceptance never closes its conditions", async () => {
    db.docs.push(doc("aps-a", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("waiver-old", { received_at: "2026-03-03T10:00:00Z" }));
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    readings.set("aps-a.pdf", APS);
    readings.set(
      "waiver-old.pdf",
      reading({ docType: "fulfillment_waiver", docDate: "2026-03-03", satisfies: [{ kind: "survey", label: null, outcome: "waived" }] }),
    );
    const withSurvey = structuredClone(APS_B);
    withSurvey.conditions.push({ ...APS.conditions[0]!, kind: "survey", label: "Survey", deadline: "2026-03-18" });
    readings.set("aps-b.pdf", withSurvey);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "survey")).toMatchObject({ status: "open", source_document_id: "aps-b" });
  });

  it("a failed re-read of a reading from before coSigned holds the conditions as they are", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-02T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set("amend-1.pdf", amendment("2026-03-14", "2026-03-04"));
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    for (const c of db.conds) c.alert_sent_at = "2026-03-05T12:00:00Z";
    const before = structuredClone(db.conds);
    for (const d of db.docs) {
      const { coSigned: _c, ...older } = d.reading as Record<string, unknown>;
      Object.assign(d, { reading: older, read_status: "pending", read_attempts: 0 });
    }
    readings.set("aps-1.pdf", new Error("model down"));
    readings.set("amend-1.pdf", new Error("model down"));
    for (let i = 0; i < 3; i++) await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(db.docs.map((d) => d.read_status)).toEqual(["failed", "failed"]);
    expect(db.conds).toEqual(before);
    expect(db.flags.slice(-2).map((f) => f.title)).toEqual([
      "Couldn't re-read aps-1.pdf. Its conditions are frozen until it's read again. Open the deal and press Read again on that document.",
      "Couldn't re-read amend-1.pdf. Its conditions are frozen until it's read again. Open the deal and press Read again on that document.",
    ]);
    db.docs.push(doc("offer-1", { received_at: "2026-03-06T10:00:00Z" }));
    readings.set("offer-1.pdf", reading({ docType: "offer", coSigned: false, conditions: [APS.conditions[0]!] }));
    const since = ledgerFrom();

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.docs[2]!.read_status).toBe("read");
    expect(db.conds).toEqual(before);
    expect(since().map((r) => r.table_name)).toEqual(["deal_documents"]);
    vi.mocked(console.warn).mockRestore();
  });

  it("before 00206 runs, a read APS with a reading from before coSigned holds the file", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    const { coSigned: _c, ...older } = db.docs[0]!.reading as Record<string, unknown>;
    db.docs[0]!.reading = older;
    const before = structuredClone(db.conds);
    db.docs.push(doc("draft-1", { received_at: "2026-03-06T10:00:00Z" }));
    readings.set("draft-1.pdf", DRAFT);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds).toEqual(before);
    // Only the draft's own misread flag: nothing about conditions.
    expect(db.flags.map((f) => f.title)).toEqual(["draft-1.pdf looks accepted but wasn't read as signed by both sides. Check it."]);
  });

  // ── Rows kept by the conditions that claim them ──

  const OTHERS = reading({
    docType: "aps",
    docDate: "2026-03-01",
    acceptanceDate: "2026-03-01",
    coSigned: true,
    conditions: [
      { ...APS.conditions[0]!, kind: "other", label: "Sale of furniture", benefits: "buyer" },
      { ...APS.conditions[0]!, kind: "other", label: "Vendor repairs roof", benefits: "buyer" },
    ],
  });

  it("an APS re-read that words one of two other conditions differently leaves no duplicate open row", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", OTHERS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[0]!, { read_status: "pending" });
    const reworded = structuredClone(OTHERS);
    reworded.conditions[1]!.label = "Seller to repair the roof";
    readings.set("aps-1.pdf", reworded);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.map((c) => [c.label, c.status])).toEqual([
      ["Sale of furniture", "open"],
      ["Vendor repairs roof", "replaced"],
      ["Seller to repair the roof", "open"],
    ]);
  });

  it("an APS re-read that no longer lists a condition replaces it", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[0]!, { read_status: "pending" });
    readings.set("aps-1.pdf", { ...APS, conditions: [APS.conditions[0]!] });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(condRows()).toEqual([
      ["inspection", "open", "aps-1", "2026-03-10"],
      ["financing", "replaced", "aps-1", "2026-03-12"],
    ]);
    expect(db.flags.map((f) => f.title)).toEqual(["Financing dropped after re-reading aps-1.pdf. Check the agreement."]);
    expect(db.flags[0]).toMatchObject({
      kind: "document_change",
      deal_file_id: FILE,
      details: { documentId: "aps-1", fileName: "aps-1.pdf", conditionId: db.conds[1]!.id },
    });
  });

  // ── Flags for what a re-read took away ──

  it("a re-read that drops a fulfilled condition replaces it without a flag", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    db.conds[1]!.status = "fulfilled";
    Object.assign(db.docs[0]!, { read_status: "pending" });
    readings.set("aps-1.pdf", { ...APS, conditions: [APS.conditions[0]!] });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds[1]!.status).toBe("replaced");
    expect(db.flags).toHaveLength(0);
  });

  it("the governing APS re-read as not signed: every condition replaced, one flag", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[0]!, { read_status: "pending" });
    readings.set("aps-1.pdf", { ...APS, coSigned: false });
    const since = ledgerFrom();

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.map((c) => c.status)).toEqual(["replaced", "replaced"]);
    // One flag per event: the dropped conditions, not also the misread.
    expect(db.flags.map((f) => f.title)).toEqual([
      "No signed agreement found after re-reading aps-1.pdf. Check that it is signed.",
    ]);
    // The flag is saved before the conditions are replaced.
    expect(since().map((r) => r.table_name)).toEqual([
      "deal_documents",
      "assistant_flags",
      "deal_conditions",
      "deal_conditions",
    ]);
  });

  it("a newer signed APS replacing conditions raises no flag", async () => {
    db.docs.push(doc("aps-a", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    readings.set("aps-a.pdf", APS);
    readings.set("aps-b.pdf", APS_B);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });
    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });

    expect(db.conds.find((c) => c.kind === "inspection")!.status).toBe("replaced");
    expect(db.flags).toHaveLength(0);
  });

  it("an amendment re-read without the condition it added flags it", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-02T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    const adds = reading({
      docType: "amendment",
      docDate: "2026-03-04",
      coSigned: true,
      conditions: [{ ...APS.conditions[0]!, kind: "water", label: "Water test", deadline: "2026-03-18" }],
    });
    readings.set("amend-1.pdf", adds);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[1]!, { read_status: "pending" });
    readings.set("amend-1.pdf", { ...adds, conditions: [] });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "water")).toMatchObject({ status: "replaced", source_document_id: "amend-1" });
    expect(db.flags.map((f) => f.title)).toEqual(["Water test dropped after re-reading amend-1.pdf. Check the agreement."]);
  });

  // ── A waiver read on its own ──

  it("a waiver read after the governing APS, dated before its acceptance and received before it, closes nothing", async () => {
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    readings.set("aps-b.pdf", APS_B);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    // It arrived before the agreement but is read only now (a retry).
    db.docs.push(doc("waiver-old", { received_at: "2026-03-04T10:00:00Z" }));
    readings.set(
      "waiver-old.pdf",
      reading({ docType: "fulfillment_waiver", docDate: "2026-03-03", satisfies: [{ kind: "financing", label: null, outcome: "fulfilled" }] }),
    );

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "financing")!.status).toBe("open");
    const rows = ledgerRows().filter((r) => r.tool_call_id === "doc:waiver-old:reading");
    expect(rows.map((r) => r.table_name)).toEqual(["deal_documents"]);
  });

  it("a waiver dated before the acceptance but received after the governing APS closes its condition", async () => {
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    db.docs.push(doc("waiver-1", { received_at: "2026-03-05T11:00:00Z" }));
    readings.set("aps-b.pdf", APS_B);
    readings.set(
      "waiver-1.pdf",
      reading({ docType: "fulfillment_waiver", docDate: "2026-03-03", satisfies: [{ kind: "financing", label: null, outcome: "fulfilled" }] }),
    );

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.find((c) => c.kind === "financing")).toMatchObject({ status: "fulfilled", satisfied_by_document_id: "waiver-1" });
  });

  it("a stored waiver received after the governing APS closes its condition when the APS is re-read", async () => {
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    db.docs.push(doc("waiver-1", { received_at: "2026-03-05T11:00:00Z" }));
    readings.set("aps-b.pdf", APS_B);
    readings.set(
      "waiver-1.pdf",
      reading({ docType: "fulfillment_waiver", docDate: "2026-03-03", satisfies: [{ kind: "financing", label: null, outcome: "waived" }] }),
    );
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    // Open it again by hand, then re-read the APS: the stored waiver closes it again.
    Object.assign(db.conds[0]!, { status: "open", satisfied_by_document_id: null, satisfied_on: null });
    Object.assign(db.docs[0]!, { read_status: "pending", read_attempts: 0 });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds[0]).toMatchObject({ status: "waived", satisfied_by_document_id: "waiver-1" });
  });

  it("a waiver read while the file is held closes the open conditions it names, as before 00206", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    // Stored before 00206: no coSigned, so the file is held.
    const { coSigned: _c, ...older } = db.docs[0]!.reading as Record<string, unknown>;
    db.docs[0]!.reading = older;
    // Dated before the acceptance: no date rule while held.
    db.docs.push(doc("waiver-1", { received_at: "2026-02-27T10:00:00Z" }));
    readings.set("waiver-1.pdf", { ...WAIVER, docDate: "2026-02-28" });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.map((c) => [c.kind, c.status, c.satisfied_by_document_id])).toEqual([
      ["inspection", "fulfilled", "waiver-1"],
      ["financing", "open", null],
    ]);
  });

  // ── Independent review: misreads flagged, holds always end in a recompute ──

  it("a reading from before coSigned re-read as not signed: conditions replaced and flagged", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    const { coSigned: _c, ...older } = db.docs[0]!.reading as Record<string, unknown>;
    Object.assign(db.docs[0]!, { reading: older, read_status: "pending", read_attempts: 0 });
    readings.set("aps-1.pdf", { ...APS, coSigned: false });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.map((c) => c.status)).toEqual(["replaced", "replaced"]);
    expect(db.flags.map((f) => f.title)).toContain(
      "No signed agreement found after re-reading aps-1.pdf. Check that it is signed.",
    );
  });

  it("the last held document re-read as another type ends the hold: one recompute, and view, alerts and rows agree", async () => {
    db.docs.push(doc("aps-a", { received_at: "2026-03-01T10:00:00Z" }));
    readings.set("aps-a.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    // x-1 governed before 00206 (an APS accepted later, with a survey) and waits to be re-read.
    db.docs.push(
      doc("x-1", {
        doc_type: "aps",
        received_at: "2026-03-05T10:00:00Z",
        doc_date: "2026-03-05",
        reading: { docType: "aps", acceptanceDate: "2026-03-05", conditions: [] },
      }),
    );
    db.conds.push({ ...db.conds[0]!, id: "cond-x", kind: "survey", label: "Survey", source_document_id: "x-1" });
    expect(fileHeld(db.docs)).toBe(true);
    readings.set("x-1.pdf", reading({ docType: "listing_agreement", summary: "A listing agreement." }));

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.docs[1]).toMatchObject({ doc_type: "listing_agreement", read_status: "read" });
    expect(fileHeld(db.docs)).toBe(false);
    const governing = governingAgreement(agreementCandidates(db.docs))!.documentId;
    expect(governing).toBe("aps-a");
    expect(db.conds.filter((c) => c.status !== "replaced").map((c) => c.source_document_id)).toEqual(["aps-a", "aps-a"]);
    expect(db.conds.find((c) => c.id === "cond-x")!.status).toBe("replaced");
    expect(db.flags.map((f) => f.title)).toEqual([
      "Conditions now follow an older agreement after re-reading x-1.pdf. Check it.",
    ]);
  });

  it("an offer the agent retyped as an APS whose re-read fails for good: its stored reading governs", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.docs.push(doc("o-1"));
    readings.set("o-1.pdf", { ...APS, docType: "offer" });
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(db.conds).toHaveLength(0);
    // The agent retypes it (setDealDocType re-queues it); every re-read fails.
    Object.assign(db.docs[0]!, { doc_type: "aps", doc_type_source: "user", read_status: "pending", read_attempts: 0 });
    readings.set("o-1.pdf", new Error("model down"));

    for (let i = 0; i < 3; i++) await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.docs[0]!.read_status).toBe("failed");
    expect(condRows()).toEqual([
      ["inspection", "open", "o-1", "2026-03-10"],
      ["financing", "open", "o-1", "2026-03-12"],
    ]);
    vi.mocked(console.warn).mockRestore();
  });

  it("an unsigned APS dated after the governing acceptance is flagged; an earlier undated-acceptance one is not", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("later-1", { received_at: "2026-03-02T10:00:00Z" }));
    db.docs.push(doc("early-1", { received_at: "2026-03-03T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set("later-1.pdf", reading({ docType: "aps", docDate: "2026-03-04", coSigned: false }));
    readings.set("early-1.pdf", reading({ docType: "aps", docDate: "2026-02-20", coSigned: false }));

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.flags.map((f) => f.title)).toEqual([
      "later-1.pdf looks accepted but wasn't read as signed by both sides. Check it.",
    ]);
    expect(condRows().map((r) => r[2])).toEqual(["aps-1", "aps-1"]);
  });

  it("the governing APS re-read as unsigned falls back to the older one, with a flag", async () => {
    db.docs.push(doc("aps-a", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("aps-b", { received_at: "2026-03-05T10:00:00Z" }));
    readings.set("aps-a.pdf", APS);
    readings.set("aps-b.pdf", APS_B);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[1]!, { read_status: "pending" });
    readings.set("aps-b.pdf", { ...APS_B, coSigned: false });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.filter((c) => c.status !== "replaced").map((c) => [c.kind, c.source_document_id])).toEqual([
      ["inspection", "aps-a"],
      ["financing", "aps-a"],
    ]);
    expect(db.flags.map((f) => f.title)).toEqual([
      "Conditions now follow an older agreement after re-reading aps-b.pdf. Check it.",
    ]);
  });

  it("an other condition is never carried by kind alone", async () => {
    db.docs.push(doc("aps-1"));
    const one = reading({ ...OTHERS, conditions: [OTHERS.conditions[0]!] });
    readings.set("aps-1.pdf", one);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[0]!, { read_status: "pending" });
    readings.set("aps-1.pdf", { ...one, conditions: [{ ...OTHERS.conditions[0]!, label: "Buyer to sell their boat" }] });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.map((c) => [c.label, c.status])).toEqual([
      ["Sale of furniture", "replaced"],
      ["Buyer to sell their boat", "open"],
    ]);
  });

  // ── Every dropped condition is flagged; flags reopen ──

  /** A pre-00206 reading: no coSigned. */
  const legacy = (d: Doc) => {
    const { coSigned: _c, ...older } = d.reading as Record<string, unknown>;
    Object.assign(d, { reading: older, read_status: "pending", read_attempts: 0 });
  };
  const NO_SIGNED = (f: string) => `No signed agreement found after re-reading ${f}. Check that it is signed.`;

  it("a legacy APS re-read unsigned whose conditions step fails once is still flagged when the next run replaces", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    legacy(db.docs[0]!);
    readings.set("aps-1.pdf", { ...APS, coSigned: false, acceptanceDate: null });
    const update = db.updateCondition.bind(db);
    let fail = true;
    db.updateCondition = async (...args) => {
      if (fail) {
        fail = false;
        throw new Error("db down");
      }
      return update(...args);
    };

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(db.docs[0]!.read_status).toBe("pending");
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.conds.map((c) => c.status)).toEqual(["replaced", "replaced"]);
    expect(db.flags.map((f) => f.title)).toEqual([NO_SIGNED("aps-1.pdf")]);
    vi.mocked(console.warn).mockRestore();
  });

  it("a legacy APS and amendment: the APS re-read unsigned first, the amendment's read replaces, with the flag", async () => {
    db.docs.push(doc("aps-1", { received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("amend-1", { received_at: "2026-03-02T10:00:00Z" }));
    readings.set("aps-1.pdf", APS);
    readings.set("amend-1.pdf", amendment("2026-03-14", "2026-03-04"));
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    db.flags = [];
    for (const d of db.docs) legacy(d);
    readings.set("aps-1.pdf", { ...APS, coSigned: false, acceptanceDate: null });

    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });
    expect(db.conds.map((c) => c.status)).toEqual(["open", "open"]);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE, batch: 1 });

    expect(db.conds.map((c) => c.status)).toEqual(["replaced", "replaced"]);
    expect(db.flags.map((f) => f.title)).toEqual([NO_SIGNED("amend-1.pdf")]);
  });

  it("the same misread on two deals gives each deal its own open flag, the second named by its address", async () => {
    const FILE2 = "00000000-0000-4000-8000-0000000000f2";
    db.addresses[FILE2] = "12 Elm St";
    db.docs.push(doc("d-1", { file_name: "APS.pdf", received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("d-2", { file_name: "APS.pdf", deal_file_id: FILE2, received_at: "2026-03-02T10:00:00Z" }));
    readings.set("APS.pdf", DRAFT);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    const misread = "APS.pdf looks accepted but wasn't read as signed by both sides. Check it.";
    expect(db.flags.map((f) => [f.title, f.deal_file_id, f.status])).toEqual([
      [misread, FILE, "open"],
      [`${misread} (12 Elm St)`, FILE2, "open"],
    ]);
  });

  it("a dismissed flag opens again when the same event recurs", async () => {
    db.docs.push(doc("draft-1"));
    readings.set("draft-1.pdf", DRAFT);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(db.flags).toHaveLength(1);
    db.flags[0]!.status = "dismissed";
    Object.assign(db.docs[0]!, { read_status: "pending" });
    const since = ledgerFrom();

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.flags).toHaveLength(1);
    expect(db.flags[0]).toMatchObject({ status: "open", deal_file_id: FILE });
    expect(since().map((r) => [r.table_name, r.action])).toEqual([
      ["deal_documents", "update"],
      ["assistant_flags", "update"],
    ]);
  });

  it("a read whose conditions step fails on its last attempt ends failed with a flag", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.docs.push(doc("aps-1", { read_attempts: 2 }));
    readings.set("aps-1.pdf", APS);
    db.insertCondition = async () => {
      throw new Error("db down");
    };

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.docs[0]).toMatchObject({ read_status: "failed", read_attempts: 3 });
    expect(db.flags.map((f) => f.title)).toEqual([
      "Couldn't finish reading aps-1.pdf. Its conditions may be out of date.",
    ]);
    vi.mocked(console.warn).mockRestore();
  });

  it("a document deleted while it was read changes no condition", async () => {
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    db.document = async () => null;
    const onFile = vi.spyOn(db, "readDocumentsOnFile");

    const res = await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(res).toMatchObject({ read: 1, conditions: 0 });
    expect(db.conds).toHaveLength(0);
    expect(onFile).not.toHaveBeenCalled();
  });

  // ── Read again; replacement flags never lost ──

  it("a flag that can't be saved leaves the conditions unreplaced; the retry replaces and flags", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);
    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    Object.assign(db.docs[0]!, { read_status: "pending" });
    readings.set("aps-1.pdf", { ...APS, coSigned: false, acceptanceDate: null });
    const insert = db.insertFlag.bind(db);
    let fail = true;
    db.insertFlag = async (row) => {
      if (fail) {
        fail = false;
        throw new Error("db down");
      }
      return insert(row);
    };

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(db.conds.map((c) => c.status)).toEqual(["open", "open"]);
    expect(db.docs[0]!.read_status).toBe("pending");

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });
    expect(db.conds.map((c) => c.status)).toEqual(["replaced", "replaced"]);
    expect(db.flags.map((f) => f.title)).toEqual([NO_SIGNED("aps-1.pdf")]);
    vi.mocked(console.warn).mockRestore();
  });

  it("a document read at last dismisses its read-failure flags on the deal, and no others", async () => {
    const flag = (id: string, title: string): AssistantFlag => ({
      id, user_id: USER, kind: "document_change", deal_file_id: FILE, mail_message_id: null, title,
      details: {}, status: "open", created_at: "", updated_at: "",
    });
    db.flags.push(
      flag("f1", "Couldn't re-read aps-1.pdf. Its conditions are frozen until it's read again. Open the deal and press Read again on that document."),
      flag("f2", "Couldn't finish reading aps-1.pdf. Its conditions may be out of date. (12 Elm St)"),
      flag("f3", "Couldn't re-read other.pdf. Its conditions are frozen until it's read again. Open the deal and press Read again on that document."),
    );
    db.docs.push(doc("aps-1"));
    readings.set("aps-1.pdf", APS);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    expect(db.flags.map((f) => [f.id, f.status])).toEqual([
      ["f1", "dismissed"],
      ["f2", "dismissed"],
      ["f3", "open"],
    ]);
    const rows = ledgerRows().filter((r) => r.table_name === "assistant_flags");
    expect(rows.map((r) => [r.row_id, r.action])).toEqual([
      ["f1", "update"],
      ["f2", "update"],
    ]);
  });

  it("when the address-suffixed title is another deal's too, the deal id suffix is used; no other deal's flag moves", async () => {
    const FILE2 = "f2000000-0000-4000-8000-0000000000f2";
    const FILE3 = "f3000000-0000-4000-8000-0000000000f3";
    db.addresses[FILE2] = "12 Elm St";
    db.addresses[FILE3] = "12 Elm St";
    db.docs.push(doc("d-1", { file_name: "APS.pdf", received_at: "2026-03-01T10:00:00Z" }));
    db.docs.push(doc("d-2", { file_name: "APS.pdf", deal_file_id: FILE2, received_at: "2026-03-02T10:00:00Z" }));
    db.docs.push(doc("d-3", { file_name: "APS.pdf", deal_file_id: FILE3, received_at: "2026-03-03T10:00:00Z" }));
    readings.set("APS.pdf", DRAFT);

    await runDocumentReading(deps(), { deadlineMs: DEADLINE });

    const misread = "APS.pdf looks accepted but wasn't read as signed by both sides. Check it.";
    expect(db.flags.map((f) => [f.title, f.deal_file_id, f.status])).toEqual([
      [misread, FILE, "open"],
      [`${misread} (12 Elm St)`, FILE2, "open"],
      [`${misread} (deal f3000000)`, FILE3, "open"],
    ]);
  });
});
