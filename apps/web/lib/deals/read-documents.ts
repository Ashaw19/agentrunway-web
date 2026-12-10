/**
 * The document read queue. Each run takes a few pending deal documents,
 * oldest first, reads each with the model (document-reader.ts) and stores
 * the reading: a summary, the document's date and, when the assistant chose
 * the type, a corrected type.
 *
 * Only the governing agreement writes conditions: the read, co-signed APS
 * with the latest acceptance date (governing-agreement.ts). Reading an APS,
 * an amendment or an offer works the deal file's conditions out again from
 * every document on it with a reading, because mail arrives in any order.
 * Each condition's final state is built in memory first, then written in at
 * most one update, only where it differs from the row:
 *   1. the governing APS's conditions, one row per (deal file, kind, label);
 *      a row already there is carried: it keeps its status, and its source
 *      moves to the governing APS. A condition matches by kind and label in
 *      any case, or, when the APS has the only condition of its kind and so
 *      does the file, by kind alone (the row keeps its label);
 *   2. the eligible amendments (co-signed, dated on or after the governing
 *      acceptance), oldest first: the conditions they add and the deadlines
 *      they move. Only the amendment just read raises document_change flags;
 *   3. every other row becomes "replaced", including one the governing APS
 *      no longer lists. Nothing is ever deleted. An open condition the read
 *      took away with no newer agreement taking over raises a flag;
 *   4. the waivers of the governing agreement, again: dated on or after its
 *      acceptance, or arrived on or after it did.
 * With no governing APS on the file, every condition is "replaced". A
 * replaced condition the governing APS or an amendment lists again comes
 * back, closed again by its waiver in the same update. A Fulfillment and/or
 * Waiver closes the open conditions it names by the same rule; one read
 * before the agreement is applied when that is read. recomputeFromStored
 * does the same from stored readings after the agent retypes or moves one.
 *
 * While the file is held (fileHeld in agreement-candidates.ts: an APS or an
 * amendment read before waits to be read again, or has a reading from before
 * coSigned), the conditions are left as they are; the last re-read works
 * them out once. Any other document whose re-read failed counts with its
 * stored reading.
 *
 * What a read does follows the document's type: the one the agent chose when
 * they chose one (doc_type_source "user"), else the one the model read. A
 * stored reading of another document on the file follows the same rule.
 *
 * Skipped without a model call: a file type the reader doesn't take, an
 * image over 5 MB or a PDF over 20 MB (the model's own limits). A user at
 * the daily cap waits for tomorrow. No read starts with under 90 seconds left
 * in the run. A read that throws, or is cut off by the run's deadline after
 * starting with a minute or more left, is tried three times, then marked
 * failed. One document's failure never stops the run.
 *
 * Every write goes to the AI activity ledger under "doc:<document id>",
 * part "reading".
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { OTHER_DOC_TYPE } from "@agent-runway/core/lib/deal-documents/checklist";
import { DEAL_CONDITION_KINDS } from "@agent-runway/core/lib/deal-documents/conditions";
import { atlanticDayStart, atlanticISODate } from "@agent-runway/core/lib/local-date";
import type {
  AssistantFlag,
  DealCondition,
  DealConditionKind,
  DealDocument,
} from "@agent-runway/core/types/database";
import { recordAssistantWrites, type AssistantWrite } from "../mail/assistant-writes";
import { dayLabel } from "../mail/deal-flags";
import { READABLE_MIME, readDealDocument, type DocumentReading } from "./document-reader";
import {
  agreementCandidate,
  countsForAgreement,
  effectiveDocType,
  fileHeld,
  isoDateOrNull,
} from "./agreement-candidates";
import { eligibleAmendments, governingAgreement, type AgreementCandidate } from "./governing-agreement";

export { effectiveDocType };

const BUCKET = "deal-documents";
const MAX_ATTEMPTS = 3;
const MB = 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * MB;
const MAX_PDF_BYTES = 20 * MB;
/** No read starts with less than this left before the run's deadline. */
const MIN_READ_MS = 90_000;
/** A read cut off by the deadline counts as an attempt when it started with this much left. */
const CUTOFF_COUNTS_MS = 60_000;
/** Pending rows looked at per run: enough to get past users at their cap. */
const PENDING_WINDOW = 50;

type Side = "buyer" | "seller" | "both";

/** The deal document columns the queue reads. */
export type PendingDocument = Pick<
  DealDocument,
  | "id" | "user_id" | "deal_file_id" | "doc_type" | "doc_type_source" | "file_name" | "storage_path"
  | "mime_type" | "size_bytes" | "read_status" | "read_attempts" | "read_at" | "summary" | "doc_date"
  | "received_at" | "reading"
>;

export type NewCondition = Pick<
  DealCondition,
  | "user_id" | "deal_file_id" | "kind" | "label" | "benefits" | "deadline" | "deadline_text"
  | "clause_quote" | "source_document_id"
>;

export type NewFlag = Omit<AssistantFlag, "id" | "status" | "created_at" | "updated_at">;

/** A document on the file with a stored reading: read, or waiting or failed to be read again. */
export type StoredReading = {
  id: string;
  read_status: DealDocument["read_status"];
  doc_type: string;
  doc_type_source: DealDocument["doc_type_source"];
  doc_date: string | null;
  received_at: string;
  reading: Record<string, unknown> | null;
};

/** The queue's reads and writes, so tests can run it in memory. */
export interface ReadDocumentsDb {
  /** Pending documents with attempts left, oldest received first. */
  pending(limit: number): Promise<PendingDocument[]>;
  /** How many of the user's documents were read at or after `sinceIso`. */
  readsSince(userId: string, sinceIso: string): Promise<number>;
  /** False when no row changed (with onlyIfPending: another run got there first). */
  updateDocument(userId: string, id: string, patch: Record<string, unknown>, onlyIfPending: boolean): Promise<boolean>;
  /** Sets doc_type only while doc_type_source is still "assistant"; false when the agent retyped it. */
  retypeDocument(userId: string, id: string, docType: string): Promise<boolean>;
  /** Andrew's side on the deal file's transaction or pipeline deal; "both" when unknown. */
  dealSide(userId: string, dealFileId: string): Promise<Side>;
  conditions(userId: string, dealFileId: string): Promise<DealCondition[]>;
  /** Null when the (deal file, kind, label) row already exists. */
  insertCondition(row: NewCondition): Promise<DealCondition | null>;
  updateCondition(userId: string, id: string, patch: Partial<DealCondition>): Promise<DealCondition>;
  /**
   * The file's documents with a stored reading, oldest received first, but
   * `exceptId`: read ones, and pending or failed ones that were read before.
   */
  readDocumentsOnFile(userId: string, dealFileId: string, exceptId: string | null): Promise<StoredReading[]>;
  /** Null when the same flag is already there. */
  insertFlag(row: NewFlag): Promise<AssistantFlag | null>;
}

export interface ReadDocumentsDeps {
  admin: SupabaseClient;
  read: typeof readDealDocument;
  download: (path: string) => Promise<Uint8Array>;
  now: () => Date;
  /** Defaults to supabaseReadDocumentsDb(admin). */
  db?: ReadDocumentsDb;
}

export interface ReadDocumentsResult {
  read: number;
  failed: number;
  skipped: number;
  /** Condition rows added. */
  conditions: number;
  capped: number;
}

// ── Supabase ────────────────────────────────────────────────────────────────

/** Downloads a file from the private deal-documents bucket. Throws on failure. */
export function supabaseDownload(admin: SupabaseClient): (path: string) => Promise<Uint8Array> {
  return async (path) => {
    const { data, error } = await admin.storage.from(BUCKET).download(path);
    if (error || !data) throw new Error(`download failed: ${error?.message ?? "no data"}`);
    return new Uint8Array(await data.arrayBuffer());
  };
}

const PENDING_COLUMNS =
  "id, user_id, deal_file_id, doc_type, doc_type_source, file_name, storage_path, mime_type, size_bytes, " +
  "read_status, read_attempts, read_at, summary, doc_date, received_at, reading";

export function supabaseReadDocumentsDb(admin: SupabaseClient): ReadDocumentsDb {
  const fail = (label: string, error: { message: string } | null) => {
    if (error) throw new Error(`${label}: ${error.message}`);
  };
  return {
    async pending(limit) {
      const { data, error } = await admin
        .from("deal_documents")
        .select(PENDING_COLUMNS)
        .eq("read_status", "pending")
        .lt("read_attempts", MAX_ATTEMPTS)
        .order("received_at", { ascending: true })
        .limit(limit);
      fail("deal_documents", error);
      return (data ?? []) as unknown as PendingDocument[];
    },
    async readsSince(userId, sinceIso) {
      const { count, error } = await admin
        .from("deal_documents")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId)
        .eq("read_status", "read")
        .gte("read_at", sinceIso);
      fail("deal_documents count", error);
      return count ?? 0;
    },
    async updateDocument(userId, id, patch, onlyIfPending) {
      let q = admin.from("deal_documents").update(patch).eq("id", id).eq("user_id", userId);
      if (onlyIfPending) q = q.eq("read_status", "pending");
      const { data, error } = await q.select("id");
      fail("deal_documents update", error);
      return (data ?? []).length > 0;
    },
    async retypeDocument(userId, id, docType) {
      const { data, error } = await admin
        .from("deal_documents")
        .update({ doc_type: docType })
        .eq("id", id)
        .eq("user_id", userId)
        .eq("doc_type_source", "assistant")
        .select("id");
      fail("deal_documents retype", error);
      return (data ?? []).length > 0;
    },
    async dealSide(userId, dealFileId) {
      const { data: file, error } = await admin
        .from("deal_files")
        .select("transaction_id, pipeline_deal_id")
        .eq("id", dealFileId)
        .eq("user_id", userId)
        .maybeSingle();
      fail("deal_files", error);
      const f = file as { transaction_id: string | null; pipeline_deal_id: string | null } | null;
      const row = f?.transaction_id
        ? await admin.from("transactions").select("side").eq("id", f.transaction_id).eq("user_id", userId).maybeSingle()
        : f?.pipeline_deal_id
          ? await admin.from("pipeline_deals").select("side").eq("id", f.pipeline_deal_id).eq("user_id", userId).maybeSingle()
          : { data: null };
      const side = (row.data as { side: string | null } | null)?.side;
      return side === "buyer" || side === "seller" || side === "both" ? side : "both";
    },
    async conditions(userId, dealFileId) {
      const { data, error } = await admin
        .from("deal_conditions")
        .select("*")
        .eq("user_id", userId)
        .eq("deal_file_id", dealFileId)
        .order("created_at", { ascending: true });
      fail("deal_conditions", error);
      return (data ?? []) as DealCondition[];
    },
    async insertCondition(row) {
      const { data, error } = await admin.from("deal_conditions").insert(row).select().single();
      if (error?.code === "23505") return null;
      fail("deal_conditions insert", error);
      return data as DealCondition;
    },
    async updateCondition(userId, id, patch) {
      const { data, error } = await admin
        .from("deal_conditions")
        .update(patch)
        .eq("id", id)
        .eq("user_id", userId)
        .select()
        .single();
      fail("deal_conditions update", error);
      return data as DealCondition;
    },
    async readDocumentsOnFile(userId, dealFileId, exceptId) {
      const { data, error } = await admin
        .from("deal_documents")
        .select("id, read_status, doc_type, doc_type_source, doc_date, reading, received_at")
        .eq("user_id", userId)
        .eq("deal_file_id", dealFileId)
        .in("read_status", ["read", "pending", "failed"])
        .order("received_at", { ascending: true });
      fail("deal_documents read on file", error);
      return ((data ?? []) as StoredReading[]).filter(
        (d) => d.id !== exceptId && (d.read_status === "read" || (d.reading !== null && d.reading !== undefined)),
      );
    },
    async insertFlag(row) {
      // The unique index is (user_id, kind, mail_message_id, title) NULLS NOT DISTINCT.
      const { data, error } = await admin
        .from("assistant_flags")
        .upsert(row, { onConflict: "user_id,kind,mail_message_id,title", ignoreDuplicates: true })
        .select();
      fail("assistant_flags insert", error);
      return ((data ?? []) as AssistantFlag[])[0] ?? null;
    },
  };
}

// ── Pure helpers ────────────────────────────────────────────────────────────

/** Why a document is skipped without a model call, or null to read it. */
function skipReason(mime: string, sizeBytes: number | null): string | null {
  if (!READABLE_MIME.has(mime)) return "type";
  if (sizeBytes == null) return null;
  if (mime === "application/pdf" ? sizeBytes > MAX_PDF_BYTES : sizeBytes > MAX_IMAGE_BYTES) return "size";
  return null;
}

const sameLabel = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const KINDS = new Set<string>(DEAL_CONDITION_KINDS);

type Satisfy = DocumentReading["satisfies"][number];
type Change = DocumentReading["changes"][number];

/** The type of another read document on the file, by the same rule. */
const storedType = (o: StoredReading) => effectiveDocType(o, o.reading?.docType);

/** The satisfies list of a stored reading of a Fulfillment and/or Waiver, else []. */
function storedSatisfies(o: StoredReading): Satisfy[] {
  const reading = o.reading;
  if (!reading || storedType(o) !== "fulfillment_waiver" || !Array.isArray(reading.satisfies)) return [];
  return (reading.satisfies as unknown[]).flatMap((s) => {
    const x = s as { kind?: unknown; label?: unknown; outcome?: unknown } | null;
    if (!x || typeof x.kind !== "string" || !KINDS.has(x.kind)) return [];
    if (x.outcome !== "fulfilled" && x.outcome !== "waived") return [];
    return [{ kind: x.kind as DealConditionKind, label: typeof x.label === "string" ? x.label : null, outcome: x.outcome }];
  });
}

/** The changes list of a stored reading of an amendment, else []. */
function storedChanges(o: StoredReading): Change[] {
  const reading = o.reading;
  if (!reading || storedType(o) !== "amendment" || !Array.isArray(reading.changes)) return [];
  return (reading.changes as unknown[]).flatMap((c) => {
    const x = c as { kind?: unknown; label?: unknown; from?: unknown; to?: unknown; quote?: unknown } | null;
    if (!x || typeof x.kind !== "string" || !KINDS.has(x.kind)) return [];
    if (typeof x.to !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(x.to)) return [];
    return [{
      kind: x.kind as DealConditionKind,
      label: typeof x.label === "string" ? x.label : null,
      field: "deadline" as const,
      from: typeof x.from === "string" ? x.from : null,
      to: x.to,
      quote: typeof x.quote === "string" ? x.quote : "",
    }];
  });
}

type ReadingCondition = DocumentReading["conditions"][number];
const BENEFITS = new Set<string>(["buyer", "seller", "both"]);

/** The conditions list of a stored reading of an APS or an amendment, else []. */
function storedConditions(o: StoredReading): ReadingCondition[] {
  const reading = o.reading;
  const type = storedType(o);
  if (!reading || (type !== "aps" && type !== "amendment") || !Array.isArray(reading.conditions)) return [];
  return (reading.conditions as unknown[]).flatMap((c) => {
    const x = c as Partial<Record<keyof ReadingCondition, unknown>> | null;
    if (!x || typeof x.kind !== "string" || !KINDS.has(x.kind)) return [];
    if (typeof x.label !== "string" || !x.label.trim() || typeof x.clauseQuote !== "string") return [];
    if (typeof x.benefits !== "string" || !BENEFITS.has(x.benefits)) return [];
    return [{
      kind: x.kind as DealConditionKind,
      label: x.label,
      benefits: x.benefits as ReadingCondition["benefits"],
      deadline: isoDateOrNull(x.deadline),
      deadlineText: typeof x.deadlineText === "string" ? x.deadlineText : null,
      clauseQuote: x.clauseQuote,
    }];
  });
}

/** A read document on the file as the recompute uses it. */
type OnFile = {
  id: string;
  candidate: AgreementCandidate;
  conditions: ReadingCondition[];
  changes: Change[];
};

// ── Runner ──────────────────────────────────────────────────────────────────

export async function runDocumentReading(
  deps: ReadDocumentsDeps,
  opts: { deadlineMs: number; batch?: number; dailyCap?: number },
): Promise<ReadDocumentsResult> {
  const db = deps.db ?? supabaseReadDocumentsDb(deps.admin);
  const batch = opts.batch ?? 3;
  const dailyCap = opts.dailyCap ?? 60;
  const result: ReadDocumentsResult = { read: 0, failed: 0, skipped: 0, conditions: 0, capped: 0 };

  let docs: PendingDocument[];
  try {
    docs = await db.pending(PENDING_WINDOW);
  } catch (err) {
    console.warn("[read-documents] pending lookup failed:", err instanceof Error ? err.message : "unknown");
    return result;
  }

  /** Reads so far today per user, counted once and kept up to date in the run. */
  const readsToday = new Map<string, number>();
  let attempts = 0;

  for (const doc of docs) {
    if (deps.now().getTime() > opts.deadlineMs) break;
    if (attempts >= batch) break;
    try {
      const outcome = await processDocument(deps, db, doc, { dailyCap, readsToday, deadlineMs: opts.deadlineMs, beforeRead: () => attempts++ });
      if (outcome.kind === "read") {
        result.read++;
        result.conditions += outcome.conditions;
      } else if (outcome.kind === "failed") result.failed++;
      else if (outcome.kind === "skipped") result.skipped++;
      else if (outcome.kind === "capped") result.capped++;
    } catch (err) {
      result.failed++;
      console.warn("[read-documents] document failed:", err instanceof Error ? err.message : "unknown");
    }
  }
  return result;
}

type Outcome =
  | { kind: "read"; conditions: number }
  | { kind: "failed" | "skipped" | "capped" | "none" };

/** The document row's columns a read changes, for the ledger. */
function docImage(d: PendingDocument): Record<string, unknown> {
  return {
    id: d.id,
    doc_type: d.doc_type,
    read_status: d.read_status,
    read_attempts: d.read_attempts,
    read_at: d.read_at,
    summary: d.summary,
    doc_date: d.doc_date,
  };
}

async function processDocument(
  deps: ReadDocumentsDeps,
  db: ReadDocumentsDb,
  doc: PendingDocument,
  ctx: { dailyCap: number; readsToday: Map<string, number>; deadlineMs: number; beforeRead: () => void },
): Promise<Outcome> {
  const now = deps.now();
  const userId = doc.user_id;
  const record = (writes: AssistantWrite[]) =>
    recordAssistantWrites(deps.admin, userId, `doc:${doc.id}`, "reading", writes);
  const updateDoc = async (patch: Record<string, unknown>, onlyIfPending: boolean): Promise<AssistantWrite | null> => {
    const ok = await db.updateDocument(userId, doc.id, patch, onlyIfPending);
    if (!ok) return null;
    // The stored reading stays out of the ledger: the row keeps it.
    const { reading: _reading, ...changed } = patch;
    const before = docImage(doc);
    return { table: "deal_documents", rowId: doc.id, action: "update", before, after: { ...before, ...changed } };
  };

  // 1. Skips.
  const mime = (doc.mime_type ?? "").trim().toLowerCase();
  if (skipReason(mime, doc.size_bytes)) {
    const w = await updateDoc({ read_status: "skipped", read_at: now.toISOString() }, true);
    if (!w) return { kind: "none" };
    await record([w]);
    return { kind: "skipped" };
  }

  // 2. Daily cap.
  let today = ctx.readsToday.get(userId);
  if (today === undefined) {
    today = await db.readsSince(userId, atlanticDayStart(atlanticISODate(now)).toISOString());
    ctx.readsToday.set(userId, today);
  }
  if (today >= ctx.dailyCap) return { kind: "capped" };

  // 3. Download and read, only with time left to finish.
  const leftMs = ctx.deadlineMs - deps.now().getTime();
  if (leftMs < MIN_READ_MS) return { kind: "none" };
  ctx.beforeRead();
  const attempts = doc.read_attempts + 1;
  const signal = AbortSignal.timeout(Math.max(1_000, leftMs));
  let reading: DocumentReading;
  try {
    const bytes = await deps.download(doc.storage_path);
    if (skipReason(mime, bytes.byteLength)) {
      const w = await updateDoc({ read_status: "skipped", read_at: deps.now().toISOString() }, true);
      if (!w) return { kind: "none" };
      await record([w]);
      return { kind: "skipped" };
    }
    const side = await db.dealSide(userId, doc.deal_file_id);
    ({ reading } = await deps.read({
      bytes,
      mimeType: mime,
      fileName: doc.file_name,
      side,
      userId,
      abortSignal: signal,
    }));
  } catch (err) {
    // Cut off by the run's own deadline. With a minute or more to read it,
    // it counts, so a document too slow to ever finish ends failed; with less,
    // it is not the document's fault and waits for the next run.
    const cutOff = signal.aborted || deps.now().getTime() >= ctx.deadlineMs;
    if (cutOff && leftMs < CUTOFF_COUNTS_MS) return { kind: "none" };
    console.warn("[read-documents] read failed:", cutOff ? "cut off by the run's deadline" : err instanceof Error ? err.message : "unknown");
    const w = await updateDoc({ read_attempts: attempts, read_status: attempts >= MAX_ATTEMPTS ? "failed" : "pending" }, true);
    if (w) await record([w]);
    return { kind: "failed" };
  }

  // 4. The document row.
  const writes: AssistantWrite[] = [];
  const readAt = deps.now();
  const patch: Record<string, unknown> = {
    summary: reading.summary,
    doc_date: reading.docDate,
    read_status: "read",
    read_at: readAt.toISOString(),
    read_attempts: attempts,
    reading,
  };
  const docWrite = await updateDoc(patch, true);
  if (!docWrite) return { kind: "none" };
  // The type in its own update, guarded on doc_type_source, so a type the
  // agent picked while the model was reading stays theirs. Never "other": a
  // reading that finds no type leaves the one the document was filed with.
  if (
    doc.doc_type_source === "assistant" &&
    reading.docType !== OTHER_DOC_TYPE &&
    reading.docType !== doc.doc_type &&
    (await db.retypeDocument(userId, doc.id, reading.docType))
  ) {
    docWrite.after = { ...docWrite.after, doc_type: reading.docType };
  }
  writes.push(docWrite);
  ctx.readsToday.set(userId, (ctx.readsToday.get(userId) ?? 0) + 1);

  // 5 and 6. Conditions.
  let added = 0;
  try {
    const satisfiedOn = (d: string | null) => d ?? atlanticISODate(readAt);
    // A type the agent chose decides what the read does, not the model's.
    const docType = effectiveDocType(doc, reading.docType);
    if (docType === "aps" || docType === "amendment" || docType === "offer") {
      // An offer too: it may be a former APS the agent retyped.
      added = await recomputeConditions(db, doc, docType, reading, writes, atlanticISODate(readAt));
    } else if (docType === "fulfillment_waiver" && reading.satisfies.length > 0) {
      // Only a waiver of the governing agreement closes its conditions. One
      // read before that agreement is applied when the agreement is read.
      const stored = await db.readDocumentsOnFile(userId, doc.deal_file_id, doc.id);
      const governing = governingDocuments(stored.filter(countsForAgreement).map(onFileOf));
      if (waiverApplies(governing, reading.docDate, doc.received_at)) {
        const conds = await db.conditions(userId, doc.deal_file_id);
        await applySatisfies(db, userId, conds, reading.satisfies, doc.id, satisfiedOn(reading.docDate), writes);
      }
    }
  } catch (err) {
    // Put the document back in the queue so the next run writes its conditions.
    console.warn("[read-documents] conditions failed:", err instanceof Error ? err.message : "unknown");
    ctx.readsToday.set(userId, Math.max(0, (ctx.readsToday.get(userId) ?? 0) - 1));
    const back = await updateDoc({ read_status: attempts >= MAX_ATTEMPTS ? "failed" : "pending", read_at: null }, false).catch(() => null);
    if (back) writes.push({ ...back, before: { ...docWrite.after } });
    await record(writes);
    return { kind: "failed" };
  }

  await record(writes);
  return { kind: "read", conditions: added };
}

/** The deal file a recompute works on. */
type FileRef = Pick<DealCondition, "user_id" | "deal_file_id">;

/** The governing APS and its eligible amendments, oldest first. */
type Governing = { aps: OnFile; amendments: OnFile[] };

/** A stored waiver as the recompute applies it. */
type StoredWaiver = { id: string; satisfies: Satisfy[]; on: string };

/**
 * Works the deal file's conditions out again after reading an APS, an
 * amendment or an offer (see the top of this file). Writes nothing while the
 * file is held. Returns how many rows were added.
 */
async function recomputeConditions(
  db: ReadDocumentsDb,
  doc: PendingDocument,
  docType: string,
  reading: DocumentReading,
  writes: AssistantWrite[],
  today: string,
): Promise<number> {
  const stored = await db.readDocumentsOnFile(doc.user_id, doc.deal_file_id, doc.id);
  if (fileHeld(stored)) return 0;
  const others = stored.filter(countsForAgreement);
  const self: OnFile = {
    id: doc.id,
    candidate: agreementCandidate({
      id: doc.id,
      doc_type: docType,
      doc_type_source: "user",
      reading: reading as unknown as Record<string, unknown>,
      doc_date: reading.docDate,
      received_at: doc.received_at,
      read_status: "read",
    }),
    conditions: docType === "aps" || docType === "amendment" ? reading.conditions : [],
    changes: docType === "amendment" ? reading.changes : [],
  };
  // What governed before this read: the document as it was stored, with the others.
  const before: OnFile[] = others.map(onFileOf);
  if (doc.reading) {
    before.push(
      onFileOf({
        id: doc.id,
        read_status: "read",
        doc_type: doc.doc_type,
        doc_type_source: doc.doc_type_source,
        doc_date: doc.doc_date,
        received_at: doc.received_at,
        reading: doc.reading,
      }),
    );
  }
  return settleConditions(db, doc, [self, ...others.map(onFileOf)], others, writes, {
    today,
    justRead: doc,
    previous: governingDocuments(before),
  });
}

/**
 * Works a deal file's conditions out again from the readings already stored,
 * with no model call: after the agent retypes or moves a document. Nothing
 * while the file is held, and no flags (the agent made the change). Writes go
 * to the AI activity ledger under "doc:<documentId>" when given, else
 * "file:<dealFileId>", part "reading".
 */
export async function recomputeFromStored(
  admin: SupabaseClient,
  userId: string,
  dealFileId: string,
  documentId?: string,
  opts: { db?: ReadDocumentsDb; now?: Date } = {},
): Promise<void> {
  const db = opts.db ?? supabaseReadDocumentsDb(admin);
  const stored = await db.readDocumentsOnFile(userId, dealFileId, null);
  if (fileHeld(stored)) return;
  const others = stored.filter(countsForAgreement);
  const writes: AssistantWrite[] = [];
  await settleConditions(db, { user_id: userId, deal_file_id: dealFileId }, others.map(onFileOf), others, writes, {
    today: atlanticISODate(opts.now ?? new Date()),
    justRead: null,
    previous: null,
  });
  await recordAssistantWrites(admin, userId, documentId ? `doc:${documentId}` : `file:${dealFileId}`, "reading", writes);
}

/**
 * The recompute itself: the governing conditions, every other row replaced
 * (with flags for a condition the document just read dropped), then the
 * waivers of the governing agreement. Returns how many rows were added.
 */
async function settleConditions(
  db: ReadDocumentsDb,
  file: FileRef,
  onFile: OnFile[],
  others: StoredReading[],
  writes: AssistantWrite[],
  opts: { today: string; justRead: PendingDocument | null; previous: Governing | null },
): Promise<number> {
  const governing = governingDocuments(onFile);
  const conds = await db.conditions(file.user_id, file.deal_file_id);
  const waivers: StoredWaiver[] = others
    .filter((w) => waiverApplies(governing, w.doc_date, w.received_at))
    .map((w) => ({ id: w.id, satisfies: storedSatisfies(w), on: w.doc_date ?? opts.today }))
    .filter((w) => w.satisfies.length > 0);
  const written = governing
    ? await writeGoverningConditions(db, file, governing, conds, waivers, writes, opts.justRead)
    : { added: 0, rowIds: new Set<string>() };
  const replaced = await replaceUnclaimed(db, file.user_id, conds, written.rowIds, writes);
  if (opts.justRead) await flagDropped(db, opts.justRead, opts.previous, governing, replaced, writes);
  for (const w of waivers) await applySatisfies(db, file.user_id, conds, w.satisfies, w.id, w.on, writes);
  return written.added;
}

/** A stored document as the recompute uses it. */
function onFileOf(o: StoredReading): OnFile {
  return { id: o.id, candidate: agreementCandidate(o), conditions: storedConditions(o), changes: storedChanges(o) };
}

/**
 * Whether a waiver closes the governing agreement's conditions: it is dated
 * (its own date, else the Atlantic day it arrived) on or after the governing
 * acceptance (else its document date), or it arrived on or after the
 * governing APS did. None with no governing APS. So an older agreement's
 * waiver never closes a condition of the governing one.
 */
function waiverApplies(governing: Governing | null, docDate: string | null, receivedAt: string): boolean {
  if (!governing) return false;
  const c = governing.aps.candidate;
  const from = c.acceptanceDate ?? c.docDate;
  if (from !== null && (isoDateOrNull(docDate) ?? atlanticISODate(new Date(receivedAt))) >= from) return true;
  const [mine, theirs] = [Date.parse(receivedAt), Date.parse(c.receivedAt)];
  return !Number.isNaN(mine) && !Number.isNaN(theirs) && mine >= theirs;
}

/** A file name for a flag title: one line, at most 120 characters. */
const titleName = (fileName: string) => fileName.replace(/\s+/g, " ").trim().slice(0, 120);

/**
 * Flags an open condition the read took away when no newer agreement took
 * over: the same governing agreement re-read without it ("<Label> dropped
 * ..."), or no signed agreement left on the file (one flag). A row counts
 * when it came from what governed before the read.
 */
async function flagDropped(
  db: ReadDocumentsDb,
  doc: PendingDocument,
  previous: Governing | null,
  governing: Governing | null,
  replaced: DealCondition[],
  writes: AssistantWrite[],
): Promise<void> {
  if (!previous) return;
  const before = new Set([previous.aps.id, ...previous.amendments.map((a) => a.id)]);
  const dropped = replaced.filter(
    (r) => r.status === "open" && r.source_document_id !== null && before.has(r.source_document_id),
  );
  if (dropped.length === 0) return;
  const name = titleName(doc.file_name);
  const raise = async (title: string, details: Record<string, unknown>) => {
    const flag = await db.insertFlag({
      user_id: doc.user_id,
      kind: "document_change",
      deal_file_id: doc.deal_file_id,
      mail_message_id: null,
      title,
      details: { documentId: doc.id, fileName: doc.file_name, ...details },
    });
    if (flag) writes.push({ table: "assistant_flags", rowId: flag.id, action: "insert", before: null, after: { ...flag } });
  };
  if (!governing) {
    await raise(`No signed agreement found after re-reading ${name}. Check that it is signed.`, {});
    return;
  }
  // A different agreement governs now: its conditions replace these, no flag.
  if (governing.aps.id !== previous.aps.id) return;
  for (const r of dropped) {
    await raise(`${r.label} dropped after re-reading ${name}. Check the agreement.`, { conditionId: r.id });
  }
}

/** The governing APS on the file and its eligible amendments, oldest first; null when no APS is co-signed. */
function governingDocuments(onFile: OnFile[]): { aps: OnFile; amendments: OnFile[] } | null {
  const candidates = onFile.map((f) => f.candidate);
  const governing = governingAgreement(candidates);
  if (!governing) return null;
  const byId = new Map(onFile.map((f) => [f.id, f]));
  return {
    aps: byId.get(governing.documentId)!,
    amendments: eligibleAmendments(candidates, governing).map((c) => byId.get(c.documentId)!),
  };
}

/** What a governing condition comes to once every governing document is applied. */
type Want = {
  kind: DealConditionKind;
  label: string;
  benefits: ReadingCondition["benefits"];
  deadline: string | null;
  deadlineText: string | null;
  clauseQuote: string;
  /** The document that first lists it: the governing APS or an amendment. */
  source: string;
  /** The row it is, when the file has it. */
  row: DealCondition | null;
  /** The change that last set its deadline, for the flag. */
  movedBy: { documentId: string; change: Change } | null;
};

/** Whether a kind and label (any label when null) name the condition, by its label or its row's. */
const names = (w: Want, kind: string, label: string | null) =>
  w.kind === kind && (label == null || sameLabel(w.label, label) || (w.row !== null && sameLabel(w.row.label, label)));

/**
 * The row a condition is, among rows no other condition took: same kind and
 * label in any case (the unique key is exact), or with `alone` (the APS has
 * the only condition of its kind) the file's only row of its kind. A row
 * still in force is matched before a replaced one.
 */
function matchRow(conds: DealCondition[], used: Set<string>, c: ReadingCondition, alone: boolean): DealCondition | null {
  const free = conds.filter((x) => !used.has(x.id) && x.kind === c.kind);
  const live = free.filter((x) => x.status !== "replaced");
  const byLabel = (rows: DealCondition[]) => rows.find((x) => sameLabel(x.label, c.label)) ?? null;
  const only = (rows: DealCondition[]) => (rows.length === 1 ? rows[0]! : null);
  return byLabel(live) ?? (alone ? only(live) : null) ?? byLabel(free) ?? (alone && live.length === 0 ? only(free) : null);
}

/**
 * The governing conditions in memory: the governing APS's, then each
 * eligible amendment's, oldest first (an amendment lists only conditions it
 * adds, so they match by label only), each amendment's deadline changes
 * applied after its conditions.
 */
function buildWants(governing: { aps: OnFile; amendments: OnFile[] }, conds: DealCondition[]): Want[] {
  const wants: Want[] = [];
  const used = new Set<string>();
  const add = (c: ReadingCondition, source: string, alone: boolean) => {
    const fields = {
      benefits: c.benefits,
      deadline: c.deadline,
      deadlineText: c.deadlineText,
      clauseQuote: c.clauseQuote,
    };
    const listed = wants.find((w) => names(w, c.kind, c.label));
    if (listed) {
      Object.assign(listed, fields, { movedBy: null });
      return;
    }
    const row = matchRow(conds, used, c, alone);
    if (row) used.add(row.id);
    wants.push({ kind: c.kind, label: c.label, ...fields, source, row, movedBy: null });
  };
  const { aps, amendments } = governing;
  for (const c of aps.conditions) add(c, aps.id, aps.conditions.filter((x) => x.kind === c.kind).length === 1);
  for (const a of amendments) {
    for (const c of a.conditions) add(c, a.id, false);
    for (const ch of a.changes) {
      const hits = wants.filter((w) => names(w, ch.kind, ch.label));
      // Without a label, a kind with more than one condition is ambiguous.
      if (hits.length !== 1) continue;
      hits[0]!.deadline = ch.to;
      hits[0]!.movedBy = { documentId: a.id, change: ch };
    }
  }
  return wants;
}

/**
 * Writes the governing conditions built in memory: a new one is inserted, a
 * row is updated once and only where it differs. A carried row keeps its
 * status and its label; its source moves to the governing APS (to an
 * amendment only from a document that no longer governs). A replaced row
 * comes back in the same update: closed by the first of the governing
 * waivers that names it, else open with its satisfied fields cleared; its
 * alert_sent_at is kept. A new deadline clears alert_sent_at. A deadline the
 * amendment just read (`justRead`) moved raises its flag.
 * Returns how many rows were added and the ids of every row a governing
 * condition is. `conds` is kept up to date.
 */
async function writeGoverningConditions(
  db: ReadDocumentsDb,
  file: FileRef,
  governing: Governing,
  conds: DealCondition[],
  waivers: StoredWaiver[],
  writes: AssistantWrite[],
  justRead: PendingDocument | null,
): Promise<{ added: number; rowIds: Set<string> }> {
  const keep = new Set([governing.aps.id, ...governing.amendments.map((a) => a.id)]);
  const rowIds = new Set<string>();
  let added = 0;
  for (const w of buildWants(governing, conds)) {
    const existing = w.row;
    if (existing) rowIds.add(existing.id);
    if (!existing) {
      const row = await db.insertCondition({
        user_id: file.user_id,
        deal_file_id: file.deal_file_id,
        kind: w.kind,
        label: w.label,
        benefits: w.benefits,
        deadline: w.deadline,
        deadline_text: w.deadlineText,
        clause_quote: w.clauseQuote,
        source_document_id: w.source,
      });
      if (!row) {
        // The exact (kind, label) row is there after all: it is this condition.
        const there = conds.find((x) => x.kind === w.kind && x.label === w.label);
        if (there) rowIds.add(there.id);
        continue;
      }
      conds.push(row);
      rowIds.add(row.id);
      writes.push({ table: "deal_conditions", rowId: row.id, action: "insert", before: null, after: { ...row } });
      added++;
      continue;
    }
    const p: Partial<DealCondition> = {};
    if (existing.status === "replaced") {
      const by = closingWaiver(existing, waivers);
      p.status = by?.outcome ?? "open";
      p.satisfied_by_document_id = by?.id ?? null;
      p.satisfied_on = by?.on ?? null;
    }
    const claim =
      w.source === governing.aps.id || existing.source_document_id === null || !keep.has(existing.source_document_id);
    if (claim && existing.source_document_id !== w.source) p.source_document_id = w.source;
    if (existing.deadline !== w.deadline) {
      p.deadline = w.deadline;
      p.alert_sent_at = null;
    }
    if (existing.deadline_text !== w.deadlineText) p.deadline_text = w.deadlineText;
    if (existing.clause_quote !== w.clauseQuote) p.clause_quote = w.clauseQuote;
    if (existing.benefits !== w.benefits) p.benefits = w.benefits;
    if (Object.keys(p).length === 0) continue;
    const i = conds.indexOf(existing);
    const updated = await db.updateCondition(file.user_id, existing.id, p);
    conds[i] = updated;
    writes.push({ table: "deal_conditions", rowId: existing.id, action: "update", before: { ...existing }, after: { ...updated } });
    if (justRead && p.deadline !== undefined && w.movedBy?.documentId === justRead.id) {
      await raiseMovedFlag(db, justRead, existing.label, existing.deadline ?? w.movedBy.change.from, w.movedBy.change, writes);
    }
  }
  return { added, rowIds };
}

/** The first governing waiver that names a row, as applySatisfies would close it. */
function closingWaiver(
  row: DealCondition,
  waivers: StoredWaiver[],
): { id: string; on: string; outcome: Satisfy["outcome"] } | null {
  for (const w of waivers) {
    const s = w.satisfies.find((x) => matching([row], x.kind, x.label).length > 0);
    if (s) return { id: w.id, on: w.on, outcome: s.outcome };
  }
  return null;
}

/** The conditions a change or a satisfy names: by kind, and by label (any case) when given. */
function matching(conds: DealCondition[], kind: string, label: string | null): DealCondition[] {
  return conds.filter((c) => c.kind === kind && (label == null || sameLabel(c.label, label)));
}

/** A document_change flag for a deadline the amendment just read moved. */
async function raiseMovedFlag(
  db: ReadDocumentsDb,
  doc: PendingDocument,
  label: string,
  old: string | null,
  ch: Change,
  writes: AssistantWrite[],
): Promise<void> {
  // The amendment's file name makes the title this deal's own: the flag's
  // unique key is per user, not per deal file.
  const on = ` on ${titleName(doc.file_name)}`;
  const title = old
    ? `${label} deadline moved from ${dayLabel(old)} to ${dayLabel(ch.to)}${on}`
    : `${label} deadline moved to ${dayLabel(ch.to)}${on}`;
  const flag = await db.insertFlag({
    user_id: doc.user_id,
    kind: "document_change",
    deal_file_id: doc.deal_file_id,
    mail_message_id: null,
    title,
    details: { documentId: doc.id, fileName: doc.file_name, quote: ch.quote },
  });
  if (flag) writes.push({ table: "assistant_flags", rowId: flag.id, action: "insert", before: null, after: { ...flag } });
}

/**
 * Every row that isn't one of the governing conditions (`rowIds`) becomes
 * "replaced", whatever its status, including a row of the governing APS that
 * its reading no longer lists; one already replaced is left alone. Returns
 * the rows as they were before.
 */
async function replaceUnclaimed(
  db: ReadDocumentsDb,
  userId: string,
  conds: DealCondition[],
  rowIds: Set<string>,
  writes: AssistantWrite[],
): Promise<DealCondition[]> {
  const replaced: DealCondition[] = [];
  for (const [i, existing] of conds.entries()) {
    if (existing.status === "replaced" || rowIds.has(existing.id)) continue;
    const updated = await db.updateCondition(userId, existing.id, { status: "replaced" });
    conds[i] = updated;
    replaced.push(existing);
    writes.push({ table: "deal_conditions", rowId: existing.id, action: "update", before: { ...existing }, after: { ...updated } });
  }
  return replaced;
}

/** Closes the open conditions each satisfy names. `conds` is kept up to date. */
async function applySatisfies(
  db: ReadDocumentsDb,
  userId: string,
  conds: DealCondition[],
  satisfies: Satisfy[],
  byDocumentId: string,
  satisfiedOn: string,
  writes: AssistantWrite[],
): Promise<void> {
  for (const s of satisfies) {
    for (const existing of matching(conds, s.kind, s.label)) {
      if (existing.status !== "open") continue;
      const updated = await db.updateCondition(userId, existing.id, {
        status: s.outcome,
        satisfied_by_document_id: byDocumentId,
        satisfied_on: satisfiedOn,
      });
      conds[conds.indexOf(existing)] = updated;
      writes.push({ table: "deal_conditions", rowId: existing.id, action: "update", before: { ...existing }, after: { ...updated } });
    }
  }
}
