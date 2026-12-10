// Shared by the upload route, the deal file actions and the documents panel.
// Pure values and checks only (no server or browser APIs), so it is testable.

import { dealDocumentPath, isOwnStoragePath } from "@agent-runway/core/lib/deal-documents/deal-files";
import { DOC_TYPES, OTHER_DOC_TYPE } from "@agent-runway/core/lib/deal-documents/checklist";

export const MAX_DEAL_DOC_BYTES = 50 * 1024 * 1024;

export const ALLOWED_DEAL_DOC_MIME: ReadonlySet<string> = new Set([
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

export const DEAL_DOC_TYPE_IDS: ReadonlySet<string> = new Set<string>([
  ...DOC_TYPES.map((t) => t.id),
  OTHER_DOC_TYPE,
]);

/** 64 lowercase hex characters. */
export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/**
 * True when `path` is exactly the path the server would compute for this
 * user, deal file, content hash and file name. Nothing the browser sends can
 * pick a different location.
 */
export function isExpectedDealPath(
  userId: string,
  dealFileId: string,
  sha256: string,
  fileName: string,
  path: string,
): boolean {
  if (!isSha256Hex(sha256) || !isOwnStoragePath(userId, path)) return false;
  return path === dealDocumentPath(userId, dealFileId, sha256, fileName);
}
