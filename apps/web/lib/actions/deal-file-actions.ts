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
import type { DealDocument, DealFile, DealParty, WorkContact } from "@agent-runway/core/types/database";

export type ActionResult<T = object> = ({ ok: true } & T) | { ok: false; error: string };

export type DealFileView = {
  file: DealFile;
  documents: DealDocument[];
  parties: (DealParty & { work_contact: WorkContact | null })[];
  checklist: ReturnType<typeof checklistStatus>;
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
    const items = checklistFor({
      side: sideFromDeal(side),
      rural: file.rural,
      condo: file.condo,
      newConstruction: file.new_construction,
    });
    return {
      ok: true,
      file,
      documents,
      parties: (parties.data ?? []) as DealFileView["parties"],
      checklist: checklistStatus(items, documents.map((d) => d.doc_type), file.not_needed ?? []),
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
      .update({ doc_type: docType })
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
