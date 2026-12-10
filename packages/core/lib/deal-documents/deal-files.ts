/**
 * Deal files: the folder of documents that belongs to one deal, from the
 * pipeline through to the closed transaction. Pure helpers plus writers that
 * take the signed-in user's own client (RLS applies), like record-writers.ts.
 *
 * Nothing here deletes a document. The one SQL function that removes duplicate
 * rows when two files merge is fn_link_deal_file_to_transaction (00195); it
 * never touches storage.
 *
 * Deno: imported through the MCP edge function's copy of core. Relative
 * imports only.
 */

import type { DbClient } from "../db-client";
import type { DealDocument, DealFile } from "../../types/database";

export type DealRef = { pipelineDealId: string } | { transactionId: string };

const MAX_NAME = 120;

/** A file name that is safe as the last segment of a storage path. */
export function safeStorageName(fileName: string): string {
  const base = (fileName ?? "").split(/[\\/]/).pop() ?? "";
  let n = base
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-")
    .replace(/-+\./g, ".")
    .replace(/^[.-]+/, "");
  const dot = n.lastIndexOf(".");
  const ext = dot > 0 && n.length - dot <= 11 ? n.slice(dot) : "";
  if (n.length > MAX_NAME) n = n.slice(0, MAX_NAME - ext.length) + ext;
  n = n.replace(/-+$/, "");
  return n && n !== ext ? n : "document";
}

export function dealDocumentPath(userId: string, dealFileId: string, sha256: string, fileName: string): string {
  return `${userId}/${dealFileId}/${sha256.slice(0, 16)}-${safeStorageName(fileName)}`;
}

/** True only for a path inside the user's own folder, with no `..` segment. */
export function isOwnStoragePath(userId: string, path: string): boolean {
  if (!userId || !path) return false;
  const parts = path.split("/");
  if (parts.length < 2 || parts[0] !== userId) return false;
  if (parts.slice(1).some((p) => p === "" || p === "." || p === "..")) return false;
  return !path.includes("\\");
}

const DUPLICATE = "23505";

async function findFile(db: DbClient, userId: string, col: string, id: string): Promise<DealFile | null> {
  const { data } = await db.from("deal_files").select("*").eq("user_id", userId).eq(col, id).maybeSingle();
  return (data as DealFile | null) ?? null;
}

/**
 * The deal's file as getOrCreateDealFile would find it, or null; never
 * creates one. `pipelineId` is the pipeline deal a new file would hang on.
 */
async function lookupDealFile(
  db: DbClient,
  userId: string,
  ref: DealRef,
): Promise<{ file: DealFile | null; pipelineId: string | null }> {
  const col = "pipelineDealId" in ref ? "pipeline_deal_id" : "transaction_id";
  const id = "pipelineDealId" in ref ? ref.pipelineDealId : ref.transactionId;
  let pipelineId: string | null = "pipelineDealId" in ref ? ref.pipelineDealId : null;

  const existing = await findFile(db, userId, col, id);
  if (existing) return { file: existing, pipelineId };

  // A closed deal's file may still sit on its pipeline deal if the hand-off at close failed.
  if ("transactionId" in ref) {
    const { data: tx } = await db.from("transactions").select("pipeline_deal_id").eq("id", id).eq("user_id", userId).maybeSingle();
    pipelineId = (tx as { pipeline_deal_id: string | null } | null)?.pipeline_deal_id ?? null;
    if (pipelineId) {
      const viaPipeline = await findFile(db, userId, "pipeline_deal_id", pipelineId);
      if (viaPipeline) return { file: viaPipeline, pipelineId };
    }
  }
  return { file: null, pipelineId };
}

/**
 * The deal's file if it has one, including a closed deal's file that still
 * sits on its pipeline deal. Never creates a file.
 */
export async function findDealFile(db: DbClient, userId: string, ref: DealRef): Promise<DealFile | null> {
  return (await lookupDealFile(db, userId, ref)).file;
}

/** The deal's file, created on first use. Asking twice returns the same file. */
export async function getOrCreateDealFile(db: DbClient, userId: string, ref: DealRef): Promise<DealFile> {
  const col = "pipelineDealId" in ref ? "pipeline_deal_id" : "transaction_id";
  const id = "pipelineDealId" in ref ? ref.pipelineDealId : ref.transactionId;

  const { file: existing, pipelineId } = await lookupDealFile(db, userId, ref);
  if (existing) return existing;

  const row = {
    id: crypto.randomUUID(),
    user_id: userId,
    pipeline_deal_id: pipelineId,
    transaction_id: "transactionId" in ref ? ref.transactionId : null,
  };
  const { error } = await db.from("deal_files").insert(row);
  if (error) {
    if (error.code === DUPLICATE) {
      const raced = await findFile(db, userId, col, id);
      if (raced) return raced;
    }
    throw new Error(error.message ?? "Could not create the deal file");
  }
  const created = await findFile(db, userId, "id", row.id);
  if (!created) throw new Error("Could not read the new deal file");
  return created;
}

export interface AddDealDocumentArgs {
  dealFileId: string;
  docType: string;
  /** Who chose the type. Defaults to the assistant. */
  docTypeSource?: "user" | "assistant";
  fileName: string;
  storagePath: string;
  mimeType: string | null;
  sizeBytes: number;
  sha256: string;
  source: "manual" | "email";
  sourceMessageId?: string;
  receivedAt?: string;
}

/** Records a document. The same bytes on the same file return the existing row. */
export async function addDealDocument(
  db: DbClient,
  userId: string,
  args: AddDealDocumentArgs,
): Promise<{ document: DealDocument; duplicate: boolean }> {
  const row = {
    id: crypto.randomUUID(),
    user_id: userId,
    deal_file_id: args.dealFileId,
    doc_type: args.docType,
    doc_type_source: args.docTypeSource ?? "assistant",
    file_name: args.fileName,
    storage_path: args.storagePath,
    mime_type: args.mimeType,
    size_bytes: args.sizeBytes,
    content_sha256: args.sha256,
    source: args.source,
    source_message_id: args.sourceMessageId ?? null,
    ...(args.receivedAt ? { received_at: args.receivedAt } : {}),
  };
  const { error } = await db.from("deal_documents").insert(row);
  if (error) {
    if (error.code === DUPLICATE) {
      const { data } = await db
        .from("deal_documents")
        .select("*")
        .eq("deal_file_id", args.dealFileId)
        .eq("content_sha256", args.sha256)
        .maybeSingle();
      if (data) return { document: data as DealDocument, duplicate: true };
    }
    throw new Error(error.message ?? "Could not save the document");
  }
  const { data } = await db.from("deal_documents").select("*").eq("id", row.id).maybeSingle();
  if (!data) throw new Error("Could not read the saved document");
  return { document: data as DealDocument, duplicate: false };
}

/**
 * Points the pipeline deal's file at the transaction it became. All the work
 * (merging a file the transaction already had, dropping duplicate rows) is in
 * fn_link_deal_file_to_transaction, which also checks the caller owns both.
 */
export async function linkDealFileToTransaction(
  db: DbClient,
  _userId: string,
  pipelineDealId: string,
  transactionId: string,
): Promise<void> {
  const client = db as unknown as {
    rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ error: { message: string } | null }>;
  };
  const { error } = await client.rpc("fn_link_deal_file_to_transaction", {
    p_pipeline_deal_id: pipelineDealId,
    p_transaction_id: transactionId,
  });
  if (error) throw new Error(error.message);
}
