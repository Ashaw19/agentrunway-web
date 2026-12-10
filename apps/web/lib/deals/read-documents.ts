/**
 * The document read queue. Each run takes a few pending deal documents,
 * oldest first, reads each with the model (document-reader.ts) and stores
 * the reading: a summary, the document's date and, when the assistant chose
 * the type, a corrected type.
 *
 * An Agreement of Purchase and Sale (or an amendment) writes its conditions,
 * one row per (deal file, kind, label); a row already there keeps its status.
 * A condition matches by kind and label in any case, or, when the APS has the
 * only condition of its kind and so does the file, by kind alone (the row
 * keeps its label). An amendment that moves a condition's deadline updates it
 * and raises a document_change flag. A Fulfillment and/or Waiver closes the
 * open conditions it names. Because mail can arrive in any order, writing an
 * APS's conditions re-applies the deadline changes of every amendment already
 * read on the file (oldest first, no flags), then every waiver.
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
  | "received_at"
>;

export type NewCondition = Pick<
  DealCondition,
  | "user_id" | "deal_file_id" | "kind" | "label" | "benefits" | "deadline" | "deadline_text"
  | "clause_quote" | "source_document_id"
>;

export type NewFlag = Omit<AssistantFlag, "id" | "status" | "created_at" | "updated_at">;

/** A read document on the file and the reading stored with it. */
export type StoredReading = {
  id: string;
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
  /** The file's other read documents, oldest received first, with their stored readings. */
  readDocumentsOnFile(userId: string, dealFileId: string, exceptId: string): Promise<StoredReading[]>;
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
  "read_status, read_attempts, read_at, summary, doc_date, received_at";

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
        .select("id, doc_type, doc_type_source, doc_date, reading, received_at")
        .eq("user_id", userId)
        .eq("deal_file_id", dealFileId)
        .eq("read_status", "read")
        .neq("id", exceptId)
        .order("received_at", { ascending: true });
      fail("deal_documents read on file", error);
      return (data ?? []) as StoredReading[];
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

/**
 * What a document is for its conditions: the type the agent chose when they
 * chose one, else the type the model read, except that a reading of "other"
 * leaves the type the document was filed with (it never retypes to other).
 */
export function effectiveDocType(
  doc: Pick<DealDocument, "doc_type" | "doc_type_source">,
  readType: unknown,
): string {
  if (doc.doc_type_source === "user") return doc.doc_type;
  return typeof readType === "string" && readType !== OTHER_DOC_TYPE ? readType : doc.doc_type;
}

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

/** Amendments oldest first: by their own date (undated last), then by when they arrived. */
function amendmentOrder(a: StoredReading, b: StoredReading): number {
  const da = a.doc_date ?? "9999-12-31";
  const db = b.doc_date ?? "9999-12-31";
  if (da !== db) return da < db ? -1 : 1;
  return a.received_at < b.received_at ? -1 : a.received_at > b.received_at ? 1 : 0;
}

/**
 * The APS's conditions with the stored amendments' deadline changes already
 * applied, so a re-read APS doesn't put an amended deadline back (and send
 * its alert again) before the change is re-applied to the rows.
 */
function withAmendedDeadlines(conditions: DocumentReading["conditions"], changes: Change[]): DocumentReading["conditions"] {
  const out = conditions.map((c) => ({ ...c }));
  for (const ch of changes) {
    const hits = out.filter((c) => c.kind === ch.kind && (ch.label == null || sameLabel(c.label, ch.label)));
    if (hits.length === 1) hits[0]!.deadline = ch.to;
  }
  return out;
}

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
    if (docType === "aps" || docType === "amendment") {
      const conds = await db.conditions(userId, doc.deal_file_id);
      const others = await db.readDocumentsOnFile(userId, doc.deal_file_id, doc.id);
      if (docType === "amendment") {
        // Changes first, so a moved deadline raises its flag even when the
        // amendment also lists the condition with its new date.
        await applyChanges(db, doc, reading.changes, conds, writes, true);
        added = await upsertConditions(db, doc, reading.conditions, conds, writes, false);
      } else {
        // The amendments already read win over the APS, oldest first.
        const amended = others
          .filter((o) => storedChanges(o).length > 0)
          .sort(amendmentOrder)
          .flatMap((o) => storedChanges(o));
        added = await upsertConditions(db, doc, withAmendedDeadlines(reading.conditions, amended), conds, writes, true);
        await applyChanges(db, doc, amended, conds, writes, false);
      }
      for (const w of others) {
        await applySatisfies(db, userId, conds, storedSatisfies(w), w.id, satisfiedOn(w.doc_date), writes);
      }
    } else if (docType === "fulfillment_waiver" && reading.satisfies.length > 0) {
      const conds = await db.conditions(userId, doc.deal_file_id);
      await applySatisfies(db, userId, conds, reading.satisfies, doc.id, satisfiedOn(reading.docDate), writes);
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

/**
 * Adds the conditions. A row already there for (kind, label) keeps its
 * status; its deadline, wording and benefit follow the document, and a new
 * deadline clears alert_sent_at so the alert is sent for the new date. With
 * `byKindAlone` (an APS), a condition whose label matches nothing is the same
 * as the file's only condition of its kind when it is also the only one of
 * its kind in the document; that row keeps its label. An amendment lists only
 * conditions it adds, so its conditions match by label only.
 * Returns how many rows were added. `conds` is kept up to date.
 */
async function upsertConditions(
  db: ReadDocumentsDb,
  doc: PendingDocument,
  conditions: DocumentReading["conditions"],
  conds: DealCondition[],
  writes: AssistantWrite[],
  byKindAlone: boolean,
): Promise<number> {
  let added = 0;
  for (const c of conditions) {
    // Same kind and label in any case is the same condition (the unique key is exact).
    let i = conds.findIndex((x) => x.kind === c.kind && sameLabel(x.label, c.label));
    if (
      i < 0 &&
      byKindAlone &&
      conditions.filter((x) => x.kind === c.kind).length === 1 &&
      conds.filter((x) => x.kind === c.kind).length === 1
    ) {
      i = conds.findIndex((x) => x.kind === c.kind);
    }
    if (i < 0) {
      const row = await db.insertCondition({
        user_id: doc.user_id,
        deal_file_id: doc.deal_file_id,
        kind: c.kind,
        label: c.label,
        benefits: c.benefits,
        deadline: c.deadline,
        deadline_text: c.deadlineText,
        clause_quote: c.clauseQuote,
        source_document_id: doc.id,
      });
      if (!row) continue;
      conds.push(row);
      writes.push({ table: "deal_conditions", rowId: row.id, action: "insert", before: null, after: { ...row } });
      added++;
      continue;
    }
    const existing = conds[i]!;
    const p: Partial<DealCondition> = {};
    if (existing.deadline !== c.deadline) {
      p.deadline = c.deadline;
      p.alert_sent_at = null;
    }
    if (existing.deadline_text !== c.deadlineText) p.deadline_text = c.deadlineText;
    if (existing.clause_quote !== c.clauseQuote) p.clause_quote = c.clauseQuote;
    if (existing.benefits !== c.benefits) p.benefits = c.benefits;
    if (Object.keys(p).length === 0) continue;
    conds[i] = await db.updateCondition(doc.user_id, existing.id, p);
    writes.push({ table: "deal_conditions", rowId: existing.id, action: "update", before: { ...existing }, after: { ...conds[i] } });
  }
  return added;
}

/** The conditions a change or a satisfy names: by kind, and by label (any case) when given. */
function matching(conds: DealCondition[], kind: string, label: string | null): DealCondition[] {
  return conds.filter((c) => c.kind === kind && (label == null || sameLabel(c.label, label)));
}

/**
 * An amendment's moved deadlines: update the condition and, with
 * `raiseFlags` (the amendment's own read), raise a flag.
 */
async function applyChanges(
  db: ReadDocumentsDb,
  doc: PendingDocument,
  changes: Change[],
  conds: DealCondition[],
  writes: AssistantWrite[],
  raiseFlags: boolean,
): Promise<void> {
  for (const ch of changes) {
    const hits = matching(conds, ch.kind, ch.label);
    // Without a label, a kind with more than one condition is ambiguous.
    if (hits.length !== 1) continue;
    const existing = hits[0]!;
    if (existing.deadline === ch.to) continue;
    const updated = await db.updateCondition(doc.user_id, existing.id, { deadline: ch.to, alert_sent_at: null });
    conds[conds.indexOf(existing)] = updated;
    writes.push({ table: "deal_conditions", rowId: existing.id, action: "update", before: { ...existing }, after: { ...updated } });
    if (!raiseFlags) continue;

    const old = existing.deadline ?? ch.from;
    // The amendment's file name makes the title this deal's own: the flag's
    // unique key is per user, not per deal file.
    const on = ` on ${doc.file_name.replace(/\s+/g, " ").trim().slice(0, 120)}`;
    const title = old
      ? `${existing.label} deadline moved from ${dayLabel(old)} to ${dayLabel(ch.to)}${on}`
      : `${existing.label} deadline moved to ${dayLabel(ch.to)}${on}`;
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
