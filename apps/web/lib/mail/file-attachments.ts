/**
 * Files the attachments the email assistant understood into one deal's
 * document file. Only non-inline attachments of an allowed type, at most
 * 50 MB. Never deletes anything; duplicates by SHA-256 are left to
 * addDealDocument. Each new row is recorded in ai_run_writes.
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  addDealDocument,
  dealDocumentPath,
  getOrCreateDealFile,
  type DealRef,
} from "@agent-runway/core/lib/deal-documents/deal-files";
import type { MailAttachmentMeta } from "@agent-runway/core/types/database";
import {
  ALLOWED_DEAL_DOC_MIME,
  DEAL_DOC_TYPE_IDS,
  MAX_DEAL_DOC_BYTES,
  inferDealDocMime,
} from "@/lib/deal-upload";
import { recordAssistantWrites, type AssistantWrite } from "./assistant-writes";

export type SkipReason = "inline" | "type" | "size" | "not_found" | "download_failed";

export interface FileAttachmentsDeps {
  admin: SupabaseClient;
  graph: {
    getAttachmentBytes: (
      accessToken: string,
      messageId: string,
      attachmentId: string,
    ) => Promise<{ bytes: Uint8Array; contentType: string | null }>;
  };
  accessToken: string;
}

export interface FileAttachmentsInput {
  userId: string;
  dealRef: DealRef;
  message: { graph_id: string; received_at: string; attachments: MailAttachmentMeta[] };
  documents: { attachmentName: string; docType: string }[];
}

export interface FileAttachmentsResult {
  filed: number;
  duplicates: number;
  skipped: Array<{ name: string; reason: SkipReason }>;
}

/** Signature logos that slipped through as non-inline are small images. */
const SMALL_IMAGE_BYTES = 20 * 1024;
const SKIP_EXTENSIONS = new Set(["ics", "vcf"]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** Exact name first, then case-insensitive when exactly one matches. */
function findByName(list: MailAttachmentMeta[], name: string): MailAttachmentMeta | null {
  const exact = list.find((a) => a.name === name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  const loose = list.filter((a) => a.name.toLowerCase() === lower);
  return loose.length === 1 ? loose[0] : null;
}

function isAlreadyStored(err: { message?: string; statusCode?: string | number; status?: number }): boolean {
  const text = `${err.message ?? ""}`.toLowerCase();
  return (
    String(err.statusCode ?? err.status ?? "") === "409" ||
    text.includes("already exists") ||
    text.includes("duplicate")
  );
}

async function existingDealFileId(admin: SupabaseClient, userId: string, ref: DealRef): Promise<string | null> {
  const col = "pipelineDealId" in ref ? "pipeline_deal_id" : "transaction_id";
  const id = "pipelineDealId" in ref ? ref.pipelineDealId : ref.transactionId;
  const { data } = await admin.from("deal_files").select("*").eq("user_id", userId).eq(col, id).maybeSingle();
  return (data as { id?: string } | null)?.id ?? null;
}

/** Names of documents already filed on this deal file from this message. */
async function namesFiledFrom(
  admin: SupabaseClient,
  userId: string,
  dealFileId: string,
  graphId: string,
): Promise<Set<string>> {
  try {
    const { data, error } = await admin
      .from("deal_documents")
      .select("file_name")
      .eq("user_id", userId)
      .eq("deal_file_id", dealFileId)
      .eq("source_message_id", graphId);
    if (error) return new Set();
    return new Set(((data ?? []) as { file_name: string }[]).map((d) => d.file_name));
  } catch {
    return new Set();
  }
}

export async function fileEmailAttachments(
  deps: FileAttachmentsDeps,
  input: FileAttachmentsInput,
): Promise<FileAttachmentsResult> {
  const { admin, graph, accessToken } = deps;
  const { userId, dealRef, message, documents } = input;
  const result: FileAttachmentsResult = { filed: 0, duplicates: 0, skipped: [] };
  const skip = (name: string, reason: SkipReason) => result.skipped.push({ name, reason });
  const writes: AssistantWrite[] = [];

  let dealFileId: string | null = null;
  const ensureFile = async (): Promise<string> => {
    if (dealFileId) return dealFileId;
    const existed = !!(await existingDealFileId(admin, userId, dealRef));
    const file = await getOrCreateDealFile(admin as never, userId, dealRef);
    dealFileId = file.id;
    if (!existed && (await existingDealFileId(admin, userId, dealRef))) {
      writes.push({ table: "deal_files", rowId: file.id, action: "insert", before: null, after: file as unknown as Record<string, unknown> });
    }
    return dealFileId;
  };

  // Filed from this message on an earlier run: count it, skip the download.
  const fileIdBefore = await existingDealFileId(admin, userId, dealRef);
  const alreadyFiled = fileIdBefore
    ? await namesFiledFrom(admin, userId, fileIdBefore, message.graph_id)
    : new Set<string>();

  const seen = new Set<string>();
  for (const doc of documents) {
    const name = doc.attachmentName;
    if (seen.has(name)) continue;
    seen.add(name);

    const real = message.attachments.filter((a) => !a.isInline);
    const att = findByName(real, name);
    if (!att) {
      skip(name, findByName(message.attachments, name) ? "inline" : "not_found");
      continue;
    }

    if (SKIP_EXTENSIONS.has(extensionOf(att.name))) { skip(name, "type"); continue; }
    const mime = inferDealDocMime(att.name, att.contentType ?? "");
    if (!mime || !ALLOWED_DEAL_DOC_MIME.has(mime)) { skip(name, "type"); continue; }
    if (mime.startsWith("image/") && att.size < SMALL_IMAGE_BYTES) { skip(name, "inline"); continue; }
    if (att.size > MAX_DEAL_DOC_BYTES) { skip(name, "size"); continue; }
    if (alreadyFiled.has(att.name)) { result.duplicates++; continue; }

    let bytes: Uint8Array;
    try {
      bytes = (await graph.getAttachmentBytes(accessToken, message.graph_id, att.id)).bytes;
    } catch {
      skip(name, "download_failed");
      continue;
    }
    if (bytes.byteLength > MAX_DEAL_DOC_BYTES) { skip(name, "size"); continue; }

    try {
      const fileId = await ensureFile();
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const storagePath = dealDocumentPath(userId, fileId, sha256, att.name);
      const { error } = await admin.storage
        .from("deal-documents")
        .upload(storagePath, bytes, { contentType: mime, upsert: false });
      if (error && !isAlreadyStored(error as { message?: string; statusCode?: string })) {
        skip(name, "download_failed");
        continue;
      }
      const { document, duplicate } = await addDealDocument(admin as never, userId, {
        dealFileId: fileId,
        docType: DEAL_DOC_TYPE_IDS.has(doc.docType) ? doc.docType : "other",
        fileName: att.name,
        storagePath,
        mimeType: mime,
        sizeBytes: bytes.byteLength,
        sha256,
        source: "email",
        sourceMessageId: message.graph_id,
        receivedAt: message.received_at,
      });
      if (duplicate) {
        result.duplicates++;
      } else {
        result.filed++;
        writes.push({ table: "deal_documents", rowId: document.id, action: "insert", before: null, after: document as unknown as Record<string, unknown> });
      }
    } catch {
      skip(name, "download_failed");
    }
  }

  if (writes.length > 0) await recordAssistantWrites(admin, userId, message.graph_id, "documents", writes);
  return result;
}
