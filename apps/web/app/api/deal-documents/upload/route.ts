// POST /api/deal-documents/upload
// Multipart: file, docType, and pipelineDealId or transactionId.
//
// The storage path is computed here from the signed-in user's id; nothing in
// the request can choose it. The bucket enforces the same MIME list and size.
// The same bytes uploaded twice to one deal file are stored once.

import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { authenticateRequest, apiError } from "@/lib/api-helpers";
import {
  addDealDocument,
  dealDocumentPath,
  getOrCreateDealFile,
  type DealRef,
} from "@agent-runway/core/lib/deal-documents/deal-files";
import { DOC_TYPES, OTHER_DOC_TYPE } from "@agent-runway/core/lib/deal-documents/checklist";
import { log } from "@/lib/logger";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_BYTES = 50 * 1024 * 1024;
const ALLOWED_MIME = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/heic",
  "text/plain",
]);
const DOC_TYPE_IDS = new Set<string>([...DOC_TYPES.map((t) => t.id), OTHER_DOC_TYPE]);

export async function POST(request: Request) {
  const auth = await authenticateRequest();
  if (auth.error) return auth.error;
  const { supabase, userId } = auth;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return apiError("Send the document as a form upload.", 400);
  }

  const file = form.get("file");
  const docType = form.get("docType");
  const pipelineDealId = form.get("pipelineDealId");
  const transactionId = form.get("transactionId");

  if (!(file instanceof File) || file.size === 0) return apiError("Choose a document to upload.", 400);
  if (file.size > MAX_BYTES) return apiError("That file is over 50 MB.", 413);
  if (!ALLOWED_MIME.has(file.type)) return apiError("That file type is not supported. Use PDF, Word, a photo or plain text.", 415);
  if (typeof docType !== "string" || !DOC_TYPE_IDS.has(docType)) return apiError("Choose a document type.", 400);

  let ref: DealRef;
  if (typeof pipelineDealId === "string" && pipelineDealId) ref = { pipelineDealId };
  else if (typeof transactionId === "string" && transactionId) ref = { transactionId };
  else return apiError("Say which deal this belongs to.", 400);

  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    const dealFile = await getOrCreateDealFile(supabase, userId, ref);
    const storagePath = dealDocumentPath(userId, dealFile.id, sha256, file.name);

    const { error: upErr } = await supabase.storage
      .from("deal-documents")
      .upload(storagePath, bytes, { contentType: file.type, upsert: false });
    // An object already at this path is the same bytes: count it as stored.
    if (upErr && !/already exists|duplicate/i.test(upErr.message)) {
      log.error({ message: upErr.message }, "deal-documents upload failed");
      return apiError("Could not store the document. Try again.", 500);
    }

    const result = await addDealDocument(supabase, userId, {
      dealFileId: dealFile.id,
      docType,
      fileName: file.name || "document",
      storagePath,
      mimeType: file.type,
      sizeBytes: file.size,
      sha256,
      source: "manual",
    });
    return NextResponse.json(result);
  } catch (e) {
    log.error({ message: e instanceof Error ? e.message : "unknown" }, "deal-documents upload failed");
    return apiError("Could not save the document. Try again.", 500);
  }
}
