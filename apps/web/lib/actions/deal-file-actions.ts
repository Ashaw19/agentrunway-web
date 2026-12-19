"use server";

/**
 * Deal file actions: read a deal's document folder, retype or move a document,
 * mark a checklist item not needed, set the property flags, get a short-lived
 * link to open a document.
 *
 * Every action checks the signed-in user and runs on that user's own client,
 * so RLS limits it to their rows. None of them deletes anything. A failure
 * comes back as { ok: false, error }, never as a throw.
 *
 * Conditions are written only by the service role, so after a move or a
 * retype has gone through on the user's own client, the admin client (every
 * write narrowed to the user's id) keeps them with the right deal: a moved
 * APS takes its conditions to the new file, the conditions a moved or
 * retyped document had fulfilled or waived open again, and the document goes
 * back in the read queue so the reader applies it afresh.
 */

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  addDealDocument,
  dealDocumentPath,
  getOrCreateDealFile,
  isOwnStoragePath,
  type DealRef,
} from "@agent-runway/core/lib/deal-documents/deal-files";
import {
  DOC_TYPES,
  OTHER_DOC_TYPE,
  checklistFor,
  checklistStatus,
  sideFromDeal,
} from "@agent-runway/core/lib/deal-documents/checklist";
import {
  ALLOWED_DEAL_DOC_MIME,
  DEAL_DOC_TYPE_IDS,
  MAX_DEAL_DOC_BYTES,
  isExpectedDealPath,
  isSha256Hex,
} from "@/lib/deal-upload";
import {
  applyConditionsToChecklist,
  conditionRows,
  type ConditionRow,
} from "@agent-runway/core/lib/deal-documents/conditions";
import { agreementCandidate, agreementCandidates, fileHeld } from "@/lib/deals/agreement-candidates";
import { governingAgreement } from "@/lib/deals/governing-agreement";
import { recomputeFromStored } from "@/lib/deals/read-documents";
import type { DealCondition, DealDocument, DealFile, DealParty, WorkContact } from "@agent-runway/core/types/database";
import type { ConditionEmailFlag } from "@/components/deal-documents/condition-view";

export type ActionResult<T = object> = ({ ok: true } & T) | { ok: false; error: string };

export type DealFileView = {
  file: DealFile;
  documents: DealDocument[];
  parties: (DealParty & { work_contact: WorkContact | null })[];
  /** Andrew's side of the deal, so the other realtor's side can be guessed. */
  dealSide: "buyer" | "seller" | "both";
  checklist: ReturnType<typeof checklistStatus>;
  /**
   * True once the conditions are in: a co-signed Agreement of Purchase and
   * Sale on the file has been read, or the file is held (an agreement waits
   * to be read again) and shows the conditions it has.
   */
  apsRead: boolean;
  /**
   * The agreement that governs the deal's conditions, or null when no signed
   * one is on file. While the file is held with none known, the latest APS
   * read before that isn't known to be unsigned, with no acceptance date.
   */
  governing: { documentId: string; acceptanceDate: string | null } | null;
  conditionRows: ConditionRow[];
  /**
   * Open notes that an email says a condition is fulfilled or waived with no
   * signed form on file. The sheet shows them on the condition as "Check by
   * hand". Empty when there are none or they could not be read.
   */
  conditionEmails: ConditionEmailFlag[];
};

const SIGNED_URL_SECONDS = 600;

async function signedInClient() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return user ? { supabase, userId: user.id } : null;
}

const NOT_SIGNED_IN = { ok: false as const, error: "Sign in to continue." };
const FAILED = (what: string) => ({ ok: false as const, error: `Could not ${what}. Try again.` });

function validRef(ref: unknown): ref is DealRef {
  const r = ref as Record<string, unknown> | null;
  return !!r && (typeof r.pipelineDealId === "string" || typeof r.transactionId === "string");
}

/**
 * The deal file's open "condition_email" notes with who sent each email and
 * when. Read on the user's own client (RLS: own rows). A failure returns
 * none: the deal file still opens, and the note stays on the morning list.
 */
async function loadConditionEmails(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  dealFileId: string,
): Promise<ConditionEmailFlag[]> {
  try {
    const { data, error } = await supabase
      .from("assistant_flags")
      .select("id, details, mail_message_id, created_at")
      .eq("user_id", userId)
      .eq("deal_file_id", dealFileId)
      .eq("kind", "condition_email")
      .eq("status", "open")
      .order("created_at", { ascending: true });
    if (error || !data?.length) return [];
    const flags = data as { id: string; details: Record<string, unknown> | null; mail_message_id: string | null }[];
    const mailIds = [...new Set(flags.map((f) => f.mail_message_id).filter((id): id is string => !!id))];
    const mail = new Map<string, { from_name: string | null; from_address: string | null; received_at: string | null; subject: string | null }>();
    if (mailIds.length) {
      const found = await supabase
        .from("mail_messages")
        .select("id, from_name, from_address, received_at, subject")
        .eq("user_id", userId)
        .in("id", mailIds);
      for (const m of (found.data ?? []) as { id: string; from_name: string | null; from_address: string | null; received_at: string | null; subject: string | null }[]) {
        mail.set(m.id, m);
      }
    }
    const text = (v: unknown) => (typeof v === "string" ? v : "");
    return flags.flatMap((f) => {
      const kind = f.details?.kind;
      if (kind !== "condition_fulfilled" && kind !== "condition_waived") return [];
      const m = f.mail_message_id ? mail.get(f.mail_message_id) : undefined;
      return [{
        id: f.id,
        kind,
        value: text(f.details?.value),
        quote: text(f.details?.quote),
        fromName: m?.from_name ?? null,
        fromAddress: m?.from_address ?? null,
        receivedAt: m?.received_at ?? null,
        subject: m?.subject ?? null,
      }];
    });
  } catch {
    return [];
  }
}

export async function getDealFile(ref: DealRef): Promise<ActionResult<DealFileView>> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    if (!validRef(ref)) return FAILED("open the deal file");
    const { supabase, userId } = me;

    const file = await getOrCreateDealFile(supabase, userId, ref);

    const dealRow = file.transaction_id
      ? await supabase.from("transactions").select("side").eq("id", file.transaction_id).eq("user_id", userId).maybeSingle()
      : file.pipeline_deal_id
        ? await supabase.from("pipeline_deals").select("side").eq("id", file.pipeline_deal_id).eq("user_id", userId).maybeSingle()
        : { data: null };
    const side = (dealRow.data as { side: "buyer" | "seller" | "both" } | null)?.side ?? "both";

    const [docs, parties] = await Promise.all([
      supabase.from("deal_documents").select("*").eq("deal_file_id", file.id).order("received_at", { ascending: false }),
      supabase.from("deal_parties").select("*, work_contact:work_contacts(*)").eq("deal_file_id", file.id),
    ]);
    if (docs.error || parties.error) return FAILED("load the deal file");

    const documents = (docs.data ?? []) as DealDocument[];
    const held = fileHeld(documents);
    const governingDoc = governingAgreement(agreementCandidates(documents));
    let governing = governingDoc
      ? { documentId: governingDoc.documentId, acceptanceDate: governingDoc.acceptanceDate }
      : null;
    if (!governing && held) {
      // Held: the conditions on file stay as they were, so the heading names
      // the latest APS read before ("Conditions from the signed agreement").
      const latest = governingAgreement(
        documents
          .filter((d) => d.reading != null && d.reading.coSigned !== false)
          .map((d) => ({ ...agreementCandidate(d), coSigned: true })),
      );
      if (latest) governing = { documentId: latest.documentId, acceptanceDate: null };
    }
    const apsRead = governing !== null || held;
    let conditions: DealCondition[] | null = null;
    if (apsRead) {
      const found = await supabase
        .from("deal_conditions")
        .select("*")
        .eq("deal_file_id", file.id)
        .eq("user_id", userId)
        .neq("status", "replaced");
      if (found.error) return FAILED("load the deal file");
      conditions = (found.data ?? []) as DealCondition[];
    }
    const conditionEmails = conditions?.some((c) => c.status === "open")
      ? await loadConditionEmails(supabase, userId, file.id)
      : [];
    const docTypes = documents.map((d) => d.doc_type);
    const items = applyConditionsToChecklist(
      checklistFor({
        side: sideFromDeal(side),
        rural: file.rural,
        condo: file.condo,
        newConstruction: file.new_construction,
      }),
      conditions,
    );
    return {
      ok: true,
      file,
      documents,
      parties: (parties.data ?? []) as DealFileView["parties"],
      dealSide: side,
      checklist: checklistStatus(items, docTypes, file.not_needed ?? []),
      apsRead,
      governing,
      conditionRows: conditions ? conditionRows(conditions, docTypes) : [],
      conditionEmails,
    };
  } catch {
    return FAILED("open the deal file");
  }
}

const KNOWN_DOC_TYPES = new Set<string>([...DOC_TYPES.map((t) => t.id), OTHER_DOC_TYPE]);
/** Types whose reading writes or closes conditions. */
const CONDITION_DOC_TYPES = new Set<string>(["aps", "amendment", "fulfillment_waiver"]);
/** Types that decide which agreement governs, or close its conditions. */
const RECOMPUTE_DOC_TYPES = new Set<string>(["aps", "amendment", "offer", "fulfillment_waiver"]);

type Admin = ReturnType<typeof createAdminClient>;

const sameLabel = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The document's type and deal file, or null when it isn't the user's. */
async function ownDocument(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  documentId: string,
): Promise<{ doc_type: string; deal_file_id: string } | null> {
  const { data } = await supabase
    .from("deal_documents")
    .select("doc_type, deal_file_id")
    .eq("id", documentId)
    .eq("user_id", userId)
    .maybeSingle();
  return (data as { doc_type: string; deal_file_id: string } | null) ?? null;
}

/**
 * Opens again the conditions the document fulfilled or waived (on one file
 * when given). A replaced condition stays replaced.
 */
async function reopenSatisfiedBy(admin: Admin, userId: string, documentId: string, dealFileId?: string): Promise<void> {
  let q = admin
    .from("deal_conditions")
    .update({ status: "open", satisfied_by_document_id: null, satisfied_on: null })
    .eq("user_id", userId)
    .eq("satisfied_by_document_id", documentId)
    .in("status", ["fulfilled", "waived"]);
  if (dealFileId) q = q.eq("deal_file_id", dealFileId);
  const { error } = await q;
  if (error) throw new Error(`reopening conditions: ${error.message}`);
}

/** Puts the document back in the read queue with all its attempts. */
async function requeueDocument(admin: Admin, userId: string, documentId: string): Promise<void> {
  const { error } = await admin
    .from("deal_documents")
    .update({ read_status: "pending", read_attempts: 0 })
    .eq("id", documentId)
    .eq("user_id", userId);
  if (error) throw new Error(`requeueing the document: ${error.message}`);
}

/**
 * After a move: the conditions the document wrote go with it, except one the
 * target file already has (same kind and label), which stays where it was;
 * conditions it closed on the old file open again; and it is read again.
 */
async function relinkMovedDocument(userId: string, documentId: string, fromFileId: string, toFileId: string): Promise<void> {
  const admin = createAdminClient();
  const { data: moving, error } = await admin
    .from("deal_conditions")
    .select("id, kind, label")
    .eq("user_id", userId)
    .eq("deal_file_id", fromFileId)
    .eq("source_document_id", documentId);
  if (error) throw new Error(`deal_conditions: ${error.message}`);
  const rows = (moving ?? []) as Array<{ id: string; kind: string; label: string }>;
  if (rows.length > 0) {
    const { data: there, error: thereError } = await admin
      .from("deal_conditions")
      .select("kind, label")
      .eq("user_id", userId)
      .eq("deal_file_id", toFileId);
    if (thereError) throw new Error(`deal_conditions: ${thereError.message}`);
    const taken = (there ?? []) as Array<{ kind: string; label: string }>;
    for (const c of rows) {
      if (taken.some((t) => t.kind === c.kind && sameLabel(t.label, c.label))) continue;
      const { error: moveError } = await admin
        .from("deal_conditions")
        .update({ deal_file_id: toFileId })
        .eq("id", c.id)
        .eq("user_id", userId);
      if (moveError?.code === "23505") continue;
      if (moveError) throw new Error(`moving a condition: ${moveError.message}`);
    }
  }
  await reopenSatisfiedBy(admin, userId, documentId, fromFileId);
  await requeueDocument(admin, userId, documentId);
  // The file it left: its conditions follow what is still on it.
  await recomputeFromStored(admin, userId, fromFileId, documentId);
}

export async function setDealDocType(documentId: string, docType: string): Promise<ActionResult> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    if (!KNOWN_DOC_TYPES.has(docType)) return { ok: false, error: "That is not a document type." };
    const before = await ownDocument(me.supabase, me.userId, documentId);
    if (!before) return FAILED("change the document type");
    const { data, error } = await me.supabase
      .from("deal_documents")
      .update({ doc_type: docType, doc_type_source: "user" })
      .eq("id", documentId)
      .eq("user_id", me.userId)
      .select("id");
    if (error || !data?.length) return FAILED("change the document type");
    if (before.doc_type !== docType && (CONDITION_DOC_TYPES.has(before.doc_type) || CONDITION_DOC_TYPES.has(docType))) {
      // The type changed what the document means for its conditions: read it again.
      try {
        const admin = createAdminClient();
        await reopenSatisfiedBy(admin, me.userId, documentId);
        await requeueDocument(admin, me.userId, documentId);
      } catch (err) {
        console.warn("[deal-file-actions] retype follow-up failed:", err instanceof Error ? err.message : "unknown");
      }
    }
    if (before.doc_type !== docType && (RECOMPUTE_DOC_TYPES.has(before.doc_type) || RECOMPUTE_DOC_TYPES.has(docType))) {
      // Its conditions follow the new type at once, from the readings on file.
      try {
        await recomputeFromStored(createAdminClient(), me.userId, before.deal_file_id, documentId);
      } catch (err) {
        console.warn("[deal-file-actions] retype recompute failed:", err instanceof Error ? err.message : "unknown");
      }
    }
    return { ok: true };
  } catch {
    return FAILED("change the document type");
  }
}

/**
 * Reads the document again, keeping its type: back in the read queue with
 * all its attempts (the "Read again" button, and what a frozen-file flag
 * asks for).
 */
export async function readDocumentAgain(documentId: string): Promise<ActionResult> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    if (typeof documentId !== "string") return FAILED("read the document again");
    const own = await ownDocument(me.supabase, me.userId, documentId);
    if (!own) return FAILED("read the document again");
    await requeueDocument(createAdminClient(), me.userId, documentId);
    return { ok: true };
  } catch {
    return FAILED("read the document again");
  }
}

export async function moveDealDocument(documentId: string, toRef: DealRef): Promise<ActionResult> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    if (!validRef(toRef)) return FAILED("move the document");
    const before = await ownDocument(me.supabase, me.userId, documentId);
    if (!before) return FAILED("move the document");
    const target = await getOrCreateDealFile(me.supabase, me.userId, toRef);
    if (target.id === before.deal_file_id) return { ok: true };
    const { data, error } = await me.supabase
      .from("deal_documents")
      .update({ deal_file_id: target.id })
      .eq("id", documentId)
      .eq("user_id", me.userId)
      .select("id");
    if (error?.code === "23505") return { ok: false, error: "That deal file already has this document." };
    if (error || !data?.length) return FAILED("move the document");
    try {
      await relinkMovedDocument(me.userId, documentId, before.deal_file_id, target.id);
    } catch (err) {
      // The move itself went through, so it is not reported as failed.
      console.warn("[deal-file-actions] moving conditions failed:", err instanceof Error ? err.message : "unknown");
    }
    return { ok: true };
  } catch {
    return FAILED("move the document");
  }
}

export async function setNotNeeded(dealFileId: string, docType: string, notNeeded: boolean): Promise<ActionResult> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    if (!KNOWN_DOC_TYPES.has(docType)) return { ok: false, error: "That is not a document type." };
    const { data: file } = await me.supabase
      .from("deal_files")
      .select("not_needed")
      .eq("id", dealFileId)
      .eq("user_id", me.userId)
      .maybeSingle();
    if (!file) return FAILED("update the checklist");
    const rest = ((file as { not_needed: string[] | null }).not_needed ?? []).filter((t: string) => t !== docType);
    const next = notNeeded ? [...rest, docType] : rest;
    const { error } = await me.supabase
      .from("deal_files")
      .update({ not_needed: next })
      .eq("id", dealFileId)
      .eq("user_id", me.userId);
    return error ? FAILED("update the checklist") : { ok: true };
  } catch {
    return FAILED("update the checklist");
  }
}

export async function setPropertyFlags(
  dealFileId: string,
  flags: { rural?: boolean; condo?: boolean; newConstruction?: boolean },
): Promise<ActionResult> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    const patch: Record<string, boolean> = {};
    if (typeof flags?.rural === "boolean") patch.rural = flags.rural;
    if (typeof flags?.condo === "boolean") patch.condo = flags.condo;
    if (typeof flags?.newConstruction === "boolean") patch.new_construction = flags.newConstruction;
    if (!Object.keys(patch).length) return { ok: true };
    const { data, error } = await me.supabase
      .from("deal_files")
      .update(patch)
      .eq("id", dealFileId)
      .eq("user_id", me.userId)
      .select("id");
    return error || !data?.length ? FAILED("save the property details") : { ok: true };
  } catch {
    return FAILED("save the property details");
  }
}

/** A link that opens the document for 10 minutes. Signed with the user's own client. */
export async function getDocumentUrl(documentId: string): Promise<ActionResult<{ url: string }>> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    const { data: row } = await me.supabase
      .from("deal_documents")
      .select("storage_path")
      .eq("id", documentId)
      .eq("user_id", me.userId)
      .maybeSingle();
    const path = (row as { storage_path: string } | null)?.storage_path;
    if (!path || !isOwnStoragePath(me.userId, path)) return FAILED("open the document");
    const { data, error } = await me.supabase.storage.from("deal-documents").createSignedUrl(path, SIGNED_URL_SECONDS);
    if (error || !data?.signedUrl) return FAILED("open the document");
    return { ok: true, url: data.signedUrl };
  } catch {
    return FAILED("open the document");
  }
}

type UploadMeta = { fileName: string; sha256: string; sizeBytes: number; mimeType: string };

function uploadMetaProblem(m: UploadMeta): string | null {
  if (!m || typeof m.fileName !== "string" || !m.fileName.trim()) return "Choose a document to upload.";
  if (!Number.isFinite(m.sizeBytes) || m.sizeBytes <= 0) return "Choose a document to upload.";
  if (m.sizeBytes > MAX_DEAL_DOC_BYTES) return "That file is over 50 MB.";
  if (!ALLOWED_DEAL_DOC_MIME.has(m.mimeType)) return "That file type is not supported. Use PDF, Word, a photo or plain text.";
  if (!isSha256Hex(m.sha256)) return "Could not read the document. Try again.";
  return null;
}

/**
 * Step 1 of a browser upload. Finds or creates the deal file and says where
 * the browser should put the bytes, or that the same bytes are already there.
 * The file itself never passes through the server.
 */
export async function prepareDealUpload(input: {
  ref: DealRef;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
}): Promise<ActionResult<{ dealFileId: string; path: string; alreadyOnFile: boolean }>> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    if (!validRef(input?.ref)) return FAILED("start the upload");
    const problem = uploadMetaProblem(input);
    if (problem) return { ok: false, error: problem };
    const file = await getOrCreateDealFile(me.supabase, me.userId, input.ref);
    const { data: existing } = await me.supabase
      .from("deal_documents")
      .select("id")
      .eq("deal_file_id", file.id)
      .eq("content_sha256", input.sha256)
      .eq("user_id", me.userId)
      .limit(1);
    const path = dealDocumentPath(me.userId, file.id, input.sha256, input.fileName);
    return { ok: true, dealFileId: file.id, path, alreadyOnFile: !!existing?.length };
  } catch {
    return FAILED("start the upload");
  }
}

/**
 * Step 2 of a browser upload, after the bytes are in storage. Checks the path
 * is the one prepareDealUpload gave and that the object is there, then records
 * the document.
 */
export async function registerDealDocument(input: {
  dealFileId: string;
  path: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  docType: string;
}): Promise<ActionResult<{ duplicate: boolean }>> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    const problem = uploadMetaProblem(input);
    if (problem) return { ok: false, error: problem };
    if (!DEAL_DOC_TYPE_IDS.has(input.docType)) return { ok: false, error: "Choose a document type." };
    if (typeof input.dealFileId !== "string" || !isExpectedDealPath(me.userId, input.dealFileId, input.sha256, input.fileName, input.path)) {
      return FAILED("save the document");
    }
    // The deal file must be the user's own.
    const { data: file } = await me.supabase
      .from("deal_files")
      .select("id")
      .eq("id", input.dealFileId)
      .eq("user_id", me.userId)
      .maybeSingle();
    if (!file) return FAILED("save the document");

    const slash = input.path.lastIndexOf("/");
    const folder = input.path.slice(0, slash);
    const name = input.path.slice(slash + 1);
    const { data: listed, error: listErr } = await me.supabase.storage
      .from("deal-documents")
      .list(folder, { search: name, limit: 10 });
    if (listErr || !listed?.some((o) => o.name === name)) return FAILED("find the uploaded document");

    const result = await addDealDocument(me.supabase, me.userId, {
      dealFileId: input.dealFileId,
      docType: input.docType,
      docTypeSource: input.docType === "other" ? "assistant" : "user",
      fileName: input.fileName.trim() || "document",
      storagePath: input.path,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
      source: "manual",
    });
    return { ok: true, duplicate: result.duplicate };
  } catch {
    return FAILED("save the document");
  }
}
