/**
 * The read queue, the deal file view and the condition alerts weigh the same
 * documents the same way: a failed re-read keeps its stored reading and still
 * counts, a pending document never does.
 */
import { describe, expect, it, vi } from "vitest";
import type { AssistantFlag, DealCondition } from "@agent-runway/core/types/database";
import { fakeSupabase } from "@/lib/ai/__tests__/helpers/fake-supabase";
import { agreementCandidates, countsForAgreement } from "@/lib/deals/agreement-candidates";
import { sendConditionAlerts } from "@/lib/deals/condition-alerts";
import { governingAgreement } from "@/lib/deals/governing-agreement";
import { runDocumentReading, type ReadDocumentsDb, type ReadDocumentsDeps, type StoredReading } from "@/lib/deals/read-documents";
import { memorySupabase } from "./helpers/memory-supabase";

const USER = "00000000-0000-4000-8000-000000000001";
const FILE = "00000000-0000-4000-8000-0000000000f1";

const storedAps = (accepted: string, label: string) => ({
  docType: "aps",
  coSigned: true,
  acceptanceDate: accepted,
  conditions: [
    { kind: "inspection", label, benefits: "buyer", deadline: "2026-12-15", deadlineText: "Dec 15", clauseQuote: "Subject to inspection." },
  ],
  satisfies: [],
  changes: [],
});

// aps-old was read; aps-new's re-read failed but it kept its reading; pend-aps is waiting (the reader would defer
// to it, so the reader half of the test leaves it out).
const FILE_DOCS = [
  { id: "aps-old", read_status: "read", doc_type: "aps", doc_type_source: "assistant", doc_date: null, received_at: "2026-12-01T12:00:00Z", reading: storedAps("2026-12-01", "Old inspection") },
  { id: "aps-new", read_status: "failed", doc_type: "aps", doc_type_source: "assistant", doc_date: null, received_at: "2026-12-03T12:00:00Z", reading: storedAps("2026-12-03", "New inspection") },
  { id: "pend-aps", read_status: "pending", doc_type: "aps", doc_type_source: "assistant", doc_date: null, received_at: "2026-12-04T12:00:00Z", reading: storedAps("2026-12-09", "Pending") },
];

describe("one agreement-candidate rule", () => {
  it("counts a read document and a failed one that kept its reading, never a pending one", () => {
    expect(FILE_DOCS.map((d) => countsForAgreement(d as never))).toEqual([true, true, false]);
    expect(countsForAgreement({ read_status: "failed", reading: null })).toBe(false);
    expect(governingAgreement(agreementCandidates(FILE_DOCS as never))?.documentId).toBe("aps-new");
  });

  it("the reader and the alerts pick the same governing agreement for a failed re-read that kept its reading", async () => {
    // Reader: reading an amendment recomputes the file's conditions from its governing APS.
    const conds: DealCondition[] = [];
    const db = {
      pending: async () => [
        { id: "amend", user_id: USER, deal_file_id: FILE, doc_type: "amendment", doc_type_source: "assistant", file_name: "a.pdf", storage_path: "p", mime_type: "application/pdf", size_bytes: 10, read_status: "pending", read_attempts: 0, read_at: null, summary: null, doc_date: null, received_at: "2026-12-06T12:00:00Z", reading: null },
      ],
      readsSince: async () => 0,
      updateDocument: async () => true,
      document: async () => ({ deal_file_id: FILE, doc_type: "amendment", doc_type_source: "assistant" as const, file_name: "a.pdf" }),
      retypeDocument: async () => true,
      dealSide: async () => "buyer" as const,
      conditions: async () => conds.map((c) => ({ ...c })),
      insertCondition: async (row) => {
        const c = { id: `c${conds.length + 1}`, status: "open", satisfied_by_document_id: null, satisfied_on: null, alert_sent_at: null, created_at: "", updated_at: "", ...row } as DealCondition;
        conds.push(c);
        return c;
      },
      updateCondition: async (_u, id, patch) => Object.assign(conds.find((c) => c.id === id)!, patch),
      readDocumentsOnFile: async () =>
        FILE_DOCS.filter((d) => d.read_status !== "pending").map((d) => d as unknown as StoredReading),
      insertFlag: async () => null as AssistantFlag | null,
      findFlag: async () => null,
      updateFlag: async () => ({}) as AssistantFlag,
      dealAddress: async () => null,
      openFlags: async () => [],
    } satisfies ReadDocumentsDb;
    const read = vi.fn(async () => ({
      reading: { docType: "amendment", summary: "Amendment.", docDate: "2026-12-06", acceptanceDate: "2026-12-06", coSigned: true, conditions: [], satisfies: [], changes: [] },
      model: "test-model",
    }));
    const deps = {
      admin: fakeSupabase({ ai_runs: [] }).client,
      db,
      read: read as unknown as ReadDocumentsDeps["read"],
      download: (async () => new Uint8Array()) as ReadDocumentsDeps["download"],
      now: () => new Date("2026-12-07T15:00:00Z"),
    } as ReadDocumentsDeps;
    await runDocumentReading(deps, { deadlineMs: Date.now() + 240_000 });
    const readerGoverning = conds.filter((c) => c.status === "open").map((c) => c.source_document_id);
    expect(readerGoverning).toEqual(["aps-new"]);

    // Alerts: a condition from aps-new alerts, one from aps-old does not.
    const tables = {
      deal_conditions: [
        { id: "x1", user_id: USER, deal_file_id: FILE, kind: "inspection", label: "New inspection", status: "open", deadline: "2026-12-15", alert_sent_at: null, source_document_id: "aps-new" },
        { id: "x2", user_id: USER, deal_file_id: FILE, kind: "financing", label: "Old financing", status: "open", deadline: "2026-12-15", alert_sent_at: null, source_document_id: "aps-old" },
      ],
      // pend-aps would hold the file (alerts as before 00206), tested on its own.
      deal_documents: FILE_DOCS.filter((d) => d.read_status !== "pending").map((d) => ({ ...d, user_id: USER, deal_file_id: FILE })),
      deal_files: [{ id: FILE, user_id: USER, transaction_id: "t1", pipeline_deal_id: null }],
      transactions: [{ id: "t1", user_id: USER, address: "12 Elm St" }],
    };
    const create = vi.fn(async () => ({}) as never);
    const r = await sendConditionAlerts(
      { admin: memorySupabase(tables).client as never, now: () => new Date("2026-12-14T14:00:00Z"), tokenForUser: async () => "tok", createAlert: create as never },
      { deadlineMs: Number.MAX_SAFE_INTEGER },
    );
    expect(r).toEqual({ sent: 1, errors: 0 });
    expect(tables.deal_conditions[0]!.alert_sent_at).not.toBeNull();
    expect(tables.deal_conditions[1]!.alert_sent_at).toBeNull();
  });
});
