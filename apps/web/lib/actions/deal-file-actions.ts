"use server";

/**
 * Deal file actions: read a deal's document folder, retype or move a document,
 * mark a checklist item not needed, set the property flags, get a short-lived
 * link to open a document.
 *
 * Every action checks the signed-in user and runs on that user's own client,
 * so RLS limits it to their rows. None of them deletes anything. A failure
 * comes back as { ok: false, error }, never as a throw.
 */

import { createClient } from "@/lib/supabase/server";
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
import type { DealCondition, DealDocument, DealFile, DealParty, WorkContact } from "@agent-runway/core/types/database";

export type ActionResult<T = object> = ({ ok: true } & T) | { ok: false; error: string };

export type DealFileView = {
  file: DealFile;
  documents: DealDocument[];
  parties: (DealParty & { work_contact: WorkContact | null })[];
  checklist: ReturnType<typeof checklistStatus>;
  /** True once an Agreement of Purchase and Sale (or amendment) on the file has been read. */
  apsRead: boolean;
  conditionRows: ConditionRow[];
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
    const apsRead = documents.some(
      (d) => (d.doc_type === "aps" || d.doc_type === "amendment") && d.read_status === "read",
    );
    let conditions: DealCondition[] | null = null;
    if (apsRead) {
      const found = await supabase.from("deal_conditions").select("*").eq("deal_file_id", file.id).eq("user_id", userId);
      if (found.error) return FAILED("load the deal file");
      conditions = (found.data ?? []) as DealCondition[];
    }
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
      checklist: checklistStatus(items, docTypes, file.not_needed ?? []),
      apsRead,
      conditionRows: conditions ? conditionRows(conditions, docTypes) : [],
    };
  } catch {
    return FAILED("open the deal file");
  }
}

const KNOWN_DOC_TYPES = new Set<string>([...DOC_TYPES.map((t) => t.id), OTHER_DOC_TYPE]);

export async function setDealDocType(documentId: string, docType: string): Promise<ActionResult> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    if (!KNOWN_DOC_TYPES.has(docType)) return { ok: false, error: "That is not a document type." };
    const { data, error } = await me.supabase
      .from("deal_documents")
      .update({ doc_type: docType, doc_type_source: "user" })
      .eq("id", documentId)
      .eq("user_id", me.userId)
      .select("id");
    if (error || !data?.length) return FAILED("change the document type");
    return { ok: true };
  } catch {
    return FAILED("change the document type");
  }
}

export async function moveDealDocument(documentId: string, toRef: DealRef): Promise<ActionResult> {
  try {
    const me = await signedInClient();
    if (!me) return NOT_SIGNED_IN;
    if (!validRef(toRef)) return FAILED("move the document");
    const target = await getOrCreateDealFile(me.supabase, me.userId, toRef);
    const { data, error } = await me.supabase
      .from("deal_documents")
      .update({ deal_file_id: target.id })
      .eq("id", documentId)
      .eq("user_id", me.userId)
      .select("id");
    if (error?.code === "23505") return { ok: false, error: "That deal file already has this document." };
    if (error || !data?.length) return FAILED("move the document");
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
