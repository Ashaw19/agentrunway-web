/**
 * The document read queue. Each run takes a few pending deal documents,
 * oldest first, reads each with the model (document-reader.ts) and stores
 * the reading: a summary, the document's date and, when the assistant chose
 * the type, a corrected type.
 *
 * Only the governing agreement writes conditions: the read, co-signed APS
 * with the latest acceptance date (governing-agreement.ts). Reading an APS,
 * an amendment or an offer, or a document that was one before this read
 * (typed as it is after the read, which the agent may have changed), works
 * the deal file's conditions out again from every document on it with a
 * reading, because mail arrives in any order.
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
 *      took away with no newer agreement taking over raises a flag, and so
 *      does governance falling back to an older agreement;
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
 * them out once; a waiver read meanwhile closes what it names as before
 * 00206. A re-read that fails for good works them out from the stored
 * reading, or, for a reading from before coSigned, flags the file as frozen.
 * Any other document whose re-read failed counts with its stored reading.
 *
 * Misreads are flagged: an APS not read as signed by both sides that shows
 * an acceptance date or is dated after the governing acceptance, and an
 * offer read as signed by both sides.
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
  waitingToBeRead,
} from "./agreement-candidates";
import { compareAgreements, eligibleAmendments, governingAgreement, type AgreementCandidate } from "./governing-agreement";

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
  /** The document's deal file and type as they are now, or null when it is gone. */
  document(
    userId: string,
    id: string,
  ): Promise<Pick<DealDocument, "deal_file_id" | "doc_type" | "doc_type_source" | "file_name"> | null>;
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
  /** The user's flag of this kind and title with no mail message (the dedupe key), or null. */
  findFlag(userId: string, kind: AssistantFlag["kind"], title: string): Promise<AssistantFlag | null>;
  updateFlag(userId: string, id: string, patch: Partial<Pick<AssistantFlag, "status" | "details" | "deal_file_id">>): Promise<AssistantFlag>;
  /** The deal file's transaction or pipeline deal address, or null. */
  dealAddress(userId: string, dealFileId: string): Promise<string | null>;
  /** The user's open flags of this kind on these deal files. */
  openFlags(userId: string, kind: AssistantFlag["kind"], dealFileIds: string[]): Promise<AssistantFlag[]>;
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
    async document(userId, id) {
      const { data, error } = await admin
        .from("deal_documents")
        .select("deal_file_id, doc_type, doc_type_source, file_name")
        .eq("id", id)
        .eq("user_id", userId)
        .maybeSingle();
      fail("deal_documents", error);
      return (data as Pick<DealDocument, "deal_file_id" | "doc_type" | "doc_type_source" | "file_name"> | null) ?? null;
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
    async findFlag(userId, kind, title) {
      const { data, error } = await admin
        .from("assistant_flags")
        .select("*")
        .eq("user_id", userId)
        .eq("kind", kind)
        .is("mail_message_id", null)
        .eq("title", title)
        .maybeSingle();
      fail("assistant_flags", error);
      return (data as AssistantFlag | null) ?? null;
    },
    async updateFlag(userId, id, patch) {
      const { data, error } = await admin
        .from("assistant_flags")
        .update(patch)
        .eq("id", id)
        .eq("user_id", userId)
        .select()
        .single();
      fail("assistant_flags update", error);
      return data as AssistantFlag;
    },
    async dealAddress(userId, dealFileId) {
      const { data: file, error } = await admin
        .from("deal_files")
        .select("transaction_id, pipeline_deal_id")
        .eq("id", dealFileId)
        .eq("user_id", userId)
        .maybeSingle();
      fail("deal_files", error);
      const f = file as { transaction_id: string | null; pipeline_deal_id: string | null } | null;
      const row = f?.transaction_id
        ? await admin.from("transactions").select("address").eq("id", f.transaction_id).eq("user_id", userId).maybeSingle()
        : f?.pipeline_deal_id
          ? await admin.from("pipeline_deals").select("address").eq("id", f.pipeline_deal_id).eq("user_id", userId).maybeSingle()
          : { data: null };
      const address = (row.data as { address: string | null } | null)?.address?.replace(/\s+/g, " ").trim();
      return address ? address.slice(0, 80) : null;
    },
    async insertFlag(row) {
      // The unique index is (user_id, kind, mail_message_id, title) NULLS NOT DISTINCT:
      // a flag already there is a 23505, so nothing is added.
      const { data, error } = await admin.from("assistant_flags").insert(row).select();
      if (error?.code === "23505") return null;
      fail("assistant_flags insert", error);
      return ((data ?? []) as AssistantFlag[])[0] ?? null;
    },
    async openFlags(userId, kind, dealFileIds) {
      const { data, error } = await admin
        .from("assistant_flags")
        .select("*")
        .eq("user_id", userId)
        .eq("kind", kind)
        .eq("status", "open")
        .in("deal_file_id", dealFileIds);
      fail("assistant_flags", error);
      return (data ?? []) as AssistantFlag[];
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
    if (!w) return { kind: "failed" };
    const failedWrites = [w];
    if (attempts >= MAX_ATTEMPTS && doc.reading) await afterFailedReRead(deps, db, doc, failedWrites);
    await record(failedWrites);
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

  // 5 and 6. Conditions, for the document as it is now: the agent may have
  // retyped or moved it while it was being read.
  let added = 0;
  try {
    const current = await db.document(userId, doc.id);
    // Deleted while it was being read: nothing to apply.
    if (current) added = await applyReading(db, doc, { ...doc, ...current }, reading, writes, atlanticISODate(readAt));
    // Read at last: its read-failure flags are done with.
    await dismissReadFailureFlags(db, doc, [doc.deal_file_id, current?.deal_file_id], writes).catch((err) =>
      console.warn("[read-documents] clearing failure flags:", err instanceof Error ? err.message : "unknown"),
    );
  } catch (err) {
    // Put the document back in the queue so the next run writes its conditions.
    console.warn("[read-documents] conditions failed:", err instanceof Error ? err.message : "unknown");
    ctx.readsToday.set(userId, Math.max(0, (ctx.readsToday.get(userId) ?? 0) - 1));
    const back = await updateDoc({ read_status: attempts >= MAX_ATTEMPTS ? "failed" : "pending", read_at: null }, false).catch(() => null);
    if (back) writes.push({ ...back, before: { ...docWrite.after } });
    if (back && attempts >= MAX_ATTEMPTS) {
      // It ends failed with its new reading, but its conditions weren't worked out.
      await raiseDocFlag(db, doc, `Couldn't finish reading ${titleName(doc.file_name)}. Its conditions may be out of date.`, {}, writes).catch(
        () => undefined,
      );
    }
    await record(writes);
    return { kind: "failed" };
  }

  await record(writes);
  return { kind: "read", conditions: added };
}

/** The deal file a recompute works on. */
type FileRef = Pick<DealCondition, "user_id" | "deal_file_id">;

/** The document a flag is about, on the deal file it goes on. */
type FlagTarget = Pick<PendingDocument, "id" | "user_id" | "deal_file_id" | "file_name">;

/** The governing APS and its eligible amendments, oldest first. */
type Governing = { aps: OnFile; amendments: OnFile[] };

/** A stored waiver as the recompute applies it. */
type StoredWaiver = { id: string; satisfies: Satisfy[]; on: string };

/** Types that decide which agreement governs. */
const AGREEMENT_TYPES = new Set(["aps", "amendment", "offer"]);

/**
 * What a reading does to the deal file's conditions. `prior` is the document
 * as the queue found it (its earlier reading and type), `doc` as it is now.
 * Reading an APS, an amendment or an offer, or a document that was one
 * before, works the conditions out again (see the top of this file); a
 * waiver closes what it names. While the file is held nothing is worked out,
 * and a waiver closes the open conditions it names as before 00206. Returns
 * how many rows were added.
 */
async function applyReading(
  db: ReadDocumentsDb,
  prior: PendingDocument,
  doc: PendingDocument,
  reading: DocumentReading,
  writes: AssistantWrite[],
  today: string,
): Promise<number> {
  // A type the agent chose decides what the read does, not the model's.
  const docType = effectiveDocType(doc, reading.docType);
  const priorType = effectiveDocType(prior, prior.reading?.docType);
  const recompute = AGREEMENT_TYPES.has(docType) || AGREEMENT_TYPES.has(priorType);
  const waiver = docType === "fulfillment_waiver" && reading.satisfies.length > 0;
  if (!recompute && !waiver) return 0;

  const userId = doc.user_id;
  const stored = await db.readDocumentsOnFile(userId, doc.deal_file_id, doc.id);
  const satisfiedOn = reading.docDate ?? today;
  if (fileHeld(stored)) {
    if (waiver) {
      const conds = await db.conditions(userId, doc.deal_file_id);
      await applySatisfies(db, userId, conds, reading.satisfies, doc.id, satisfiedOn, writes);
    }
    await flagMisread(db, doc, docType, reading, null, writes);
    return 0;
  }
  const others = stored.filter(countsForAgreement);
  if (!recompute) {
    // Only a waiver of the governing agreement closes its conditions. One
    // read before that agreement is applied when the agreement is read.
    const governing = governingDocuments(others.map((o) => onFileOf(o)));
    if (waiverApplies(governing, reading.docDate, doc.received_at)) {
      const conds = await db.conditions(userId, doc.deal_file_id);
      await applySatisfies(db, userId, conds, reading.satisfies, doc.id, satisfiedOn, writes);
    }
    return 0;
  }

  // The new reading, typed as it is now.
  const self: StoredReading = {
    id: doc.id,
    read_status: "read",
    doc_type: docType,
    doc_type_source: "user",
    doc_date: reading.docDate,
    received_at: doc.received_at,
    reading: reading as unknown as Record<string, unknown>,
  };
  // What governed before this read: the others, and the document as it was
  // stored when it was on this file. A reading from before coSigned governed.
  const before = others.map((o) => onFileOf(o, true));
  if (prior.reading && prior.deal_file_id === doc.deal_file_id) {
    before.push(onFileOf({ ...prior, read_status: "read", reading: prior.reading }, true));
  }
  const settled = await settleConditions(db, doc, [onFileOf(self), ...others.map((o) => onFileOf(o))], [...others, self], writes, {
    today,
    justRead: doc,
    previous: governingDocuments(before),
  });
  // One flag per event: a dropped-condition flag already says what to check.
  if (!settled.flagged) await flagMisread(db, doc, docType, reading, settled.governing, writes);
  return settled.added;
}

/**
 * A document with a stored reading whose re-read has failed for good. With a
 * reading from before coSigned the file stays held: a flag says so. Else it
 * counts with its stored reading, so the conditions are worked out from it.
 * Never throws.
 */
async function afterFailedReRead(
  deps: ReadDocumentsDeps,
  db: ReadDocumentsDb,
  doc: PendingDocument,
  writes: AssistantWrite[],
): Promise<void> {
  try {
    if (waitingToBeRead({ ...doc, read_status: "failed" })) {
      await raiseDocFlag(
        db,
        doc,
        `Couldn't re-read ${titleName(doc.file_name)}. Its conditions are frozen until it's read again. ` +
          "Open the deal and press Read again on that document.",
        {},
        writes,
      );
      return;
    }
    await recomputeFromStored(deps.admin, doc.user_id, doc.deal_file_id, doc.id, { db, now: deps.now() });
  } catch (err) {
    console.warn("[read-documents] after a failed re-read:", err instanceof Error ? err.message : "unknown");
  }
}

/** The read-failure flags' titles for a document, without any deal suffix. */
const readFailureTitles = (fileName: string) => [
  `Couldn't re-read ${titleName(fileName)}. `,
  `Couldn't finish reading ${titleName(fileName)}. `,
];

/** Dismisses the open read-failure flags of a document that has now been read. */
async function dismissReadFailureFlags(
  db: ReadDocumentsDb,
  doc: PendingDocument,
  dealFileIds: Array<string | undefined>,
  writes: AssistantWrite[],
): Promise<void> {
  const ids = [...new Set(dealFileIds.filter((x): x is string => !!x))];
  const prefixes = readFailureTitles(doc.file_name);
  for (const f of await db.openFlags(doc.user_id, "document_change", ids)) {
    if (!prefixes.some((p) => f.title.startsWith(p))) continue;
    const updated = await db.updateFlag(doc.user_id, f.id, { status: "dismissed" });
    writes.push({ table: "assistant_flags", rowId: f.id, action: "update", before: { ...f }, after: { ...updated } });
  }
}

/**
 * Flags a reading that looks wrong: an APS not read as signed by both sides
 * that shows an acceptance date, or is dated after the governing acceptance;
 * an offer read as signed by both sides.
 */
async function flagMisread(
  db: ReadDocumentsDb,
  doc: PendingDocument,
  docType: string,
  reading: DocumentReading,
  governing: Governing | null,
  writes: AssistantWrite[],
): Promise<void> {
  const name = titleName(doc.file_name);
  if (docType === "aps" && !reading.coSigned) {
    const from = governing ? (governing.aps.candidate.acceptanceDate ?? governing.aps.candidate.docDate) : null;
    const dated = isoDateOrNull(reading.acceptanceDate) ?? isoDateOrNull(reading.docDate);
    if (isoDateOrNull(reading.acceptanceDate) || (from !== null && dated !== null && dated > from)) {
      await raiseDocFlag(db, doc, `${name} looks accepted but wasn't read as signed by both sides. Check it.`, {}, writes);
    }
  }
  if (docType === "offer" && reading.coSigned) {
    await raiseDocFlag(
      db,
      doc,
      `${name} looks like an accepted offer. If it's the agreement, change its type to Agreement of Purchase and Sale.`,
      {},
      writes,
    );
  }
}

/**
 * Works a deal file's conditions out again from the readings already stored,
 * with no model call: after the agent retypes or moves a document. Nothing
 * while the file is held. With no signed agreement left, open conditions
 * replaced raise the same flag as a read, naming `documentId`. Writes go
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
  // The document the agent changed names the flag when no signed agreement is left.
  const changed = documentId ? await db.document(userId, documentId) : null;
  const flagFor: FlagTarget | null =
    changed && documentId
      ? { id: documentId, user_id: userId, deal_file_id: dealFileId, file_name: changed.file_name }
      : null;
  await settleConditions(db, { user_id: userId, deal_file_id: dealFileId }, others.map((o) => onFileOf(o)), others, writes, {
    today: atlanticISODate(opts.now ?? new Date()),
    justRead: null,
    flagFor,
    previous: null,
  });
  await recordAssistantWrites(admin, userId, documentId ? `doc:${documentId}` : `file:${dealFileId}`, "reading", writes);
}

/**
 * The recompute itself: the governing conditions, every other row replaced
 * (with flags for a condition the document just read dropped), then the
 * waivers of the governing agreement. Returns how many rows were added, the
 * governing agreement, and whether a flag was raised for what was dropped.
 */
async function settleConditions(
  db: ReadDocumentsDb,
  file: FileRef,
  onFile: OnFile[],
  others: StoredReading[],
  writes: AssistantWrite[],
  opts: { today: string; justRead: PendingDocument | null; flagFor?: FlagTarget | null; previous: Governing | null },
): Promise<{ added: number; governing: Governing | null; flagged: boolean }> {
  const governing = governingDocuments(onFile);
  const conds = await db.conditions(file.user_id, file.deal_file_id);
  const waivers: StoredWaiver[] = others
    .filter((w) => waiverApplies(governing, w.doc_date, w.received_at))
    .map((w) => ({ id: w.id, satisfies: storedSatisfies(w), on: w.doc_date ?? opts.today }))
    .filter((w) => w.satisfies.length > 0);
  const written = governing
    ? await writeGoverningConditions(db, file, governing, conds, waivers, writes, opts.justRead)
    : { added: 0, rowIds: new Set<string>() };
  // Flags first: if one can't be saved, nothing is replaced yet and the retry flags again.
  const unclaimed = conds.filter((c) => c.status !== "replaced" && !written.rowIds.has(c.id));
  const flagFor = opts.flagFor ?? opts.justRead;
  const flagged = flagFor ? await flagDropped(db, flagFor, opts.previous, governing, unclaimed, writes) : false;
  await replaceUnclaimed(db, file.user_id, conds, written.rowIds, writes);
  for (const w of waivers) await applySatisfies(db, file.user_id, conds, w.satisfies, w.id, w.on, writes);
  return { added: written.added, governing, flagged };
}

/**
 * A stored document as the recompute uses it. With `legacyGoverned` (what
 * governed before a read), a reading from before coSigned counts as signed:
 * before 00206 every APS read governed.
 */
function onFileOf(o: StoredReading, legacyGoverned = false): OnFile {
  const candidate = agreementCandidate(o);
  if (legacyGoverned && o.reading && !("coSigned" in o.reading)) candidate.coSigned = true;
  return { id: o.id, candidate, conditions: storedConditions(o), changes: storedChanges(o) };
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
 * A document_change flag on the document's deal file. Flags are unique per
 * user, kind and title, so when this one is already there: on this deal, a
 * dismissed one opens again with the new details (an open one stays as it
 * is); on another deal, this deal gets its own, its title ending in the
 * deal's address, else (no address, or that title is another deal's too) a
 * short deal file id. Another deal's flag is never moved or reopened.
 */
async function raiseDocFlag(
  db: ReadDocumentsDb,
  doc: FlagTarget,
  title: string,
  details: Record<string, unknown>,
  writes: AssistantWrite[],
): Promise<void> {
  const full = { documentId: doc.id, fileName: doc.file_name, ...details };
  /** True when the flag is in place on this deal under `t`; false when `t` is another deal's. */
  const place = async (t: string): Promise<boolean> => {
    const flag = await db.insertFlag({
      user_id: doc.user_id,
      kind: "document_change",
      deal_file_id: doc.deal_file_id,
      mail_message_id: null,
      title: t,
      details: full,
    });
    if (flag) {
      writes.push({ table: "assistant_flags", rowId: flag.id, action: "insert", before: null, after: { ...flag } });
      return true;
    }
    const existing = await db.findFlag(doc.user_id, "document_change", t);
    if (!existing) return true;
    if (existing.deal_file_id !== null && existing.deal_file_id !== doc.deal_file_id) return false;
    if (existing.status === "open" && existing.deal_file_id === doc.deal_file_id) return true;
    const reopened = await db.updateFlag(doc.user_id, existing.id, { status: "open", details: full, deal_file_id: doc.deal_file_id });
    writes.push({ table: "assistant_flags", rowId: existing.id, action: "update", before: { ...existing }, after: { ...reopened } });
    return true;
  };
  if (await place(title)) return;
  const address = await db.dealAddress(doc.user_id, doc.deal_file_id);
  if (address && (await place(`${title} (${address})`))) return;
  await place(`${title} (deal ${doc.deal_file_id.slice(0, 8)})`);
}

/**
 * Flags what a read took away when no newer agreement took over. With no
 * governing agreement left, any open condition replaced (its source is the
 * record of what governed) gives one flag. Else, against what governed
 * before the read: governance fell back to an older agreement (one flag), or
 * the same agreement was re-read without an open condition of its own or of
 * its amendments ("<Label> dropped ..."). Returns whether it flagged.
 */
async function flagDropped(
  db: ReadDocumentsDb,
  doc: FlagTarget,
  previous: Governing | null,
  governing: Governing | null,
  replaced: DealCondition[],
  writes: AssistantWrite[],
): Promise<boolean> {
  const name = titleName(doc.file_name);
  const open = replaced.filter((r) => r.status === "open" && r.source_document_id !== null);
  if (!governing) {
    if (open.length === 0) return false;
    await raiseDocFlag(db, doc, `No signed agreement found after re-reading ${name}. Check that it is signed.`, {}, writes);
    return true;
  }
  if (!previous) return false;
  if (governing.aps.id !== previous.aps.id) {
    // A newer agreement took over: its conditions replace these, no flag.
    if (compareAgreements(governing.aps.candidate, previous.aps.candidate) >= 0) return false;
    await raiseDocFlag(db, doc, `Conditions now follow an older agreement after re-reading ${name}. Check it.`, {}, writes);
    return true;
  }
  const before = new Set([previous.aps.id, ...previous.amendments.map((a) => a.id)]);
  const dropped = open.filter((r) => before.has(r.source_document_id!));
  for (const r of dropped) {
    await raiseDocFlag(db, doc, `${r.label} dropped after re-reading ${name}. Check the agreement.`, { conditionId: r.id }, writes);
  }
  return dropped.length > 0;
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
  // "other" covers unrelated conditions, so it is never carried by kind alone.
  for (const c of aps.conditions) {
    add(c, aps.id, c.kind !== "other" && aps.conditions.filter((x) => x.kind === c.kind).length === 1);
  }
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
  await raiseDocFlag(db, doc, title, { quote: ch.quote }, writes);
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
