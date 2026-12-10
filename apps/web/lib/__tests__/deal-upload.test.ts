import { describe, expect, it } from "vitest";
import { dealDocumentPath } from "@agent-runway/core/lib/deal-documents/deal-files";
import {
  ALLOWED_DEAL_DOC_MIME,
  DEAL_DOC_TYPE_IDS,
  MAX_DEAL_DOC_BYTES,
  isExpectedDealPath,
  inferDealDocMime,
  isSha256Hex,
} from "../deal-upload";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "22222222-2222-4222-8222-222222222222";
const FILE = "33333333-3333-4333-8333-333333333333";
const SHA = "ab".repeat(32);

describe("isSha256Hex", () => {
  it("accepts 64 lowercase hex characters", () => {
    expect(isSha256Hex(SHA)).toBe(true);
  });
  it("rejects uppercase, short, long, non-hex and non-strings", () => {
    expect(isSha256Hex(SHA.toUpperCase())).toBe(false);
    expect(isSha256Hex(SHA.slice(1))).toBe(false);
    expect(isSha256Hex(SHA + "a")).toBe(false);
    expect(isSha256Hex("zz".repeat(32))).toBe(false);
    expect(isSha256Hex(undefined)).toBe(false);
    expect(isSha256Hex(12)).toBe(false);
  });
});

describe("isExpectedDealPath", () => {
  const good = dealDocumentPath(USER, FILE, SHA, "Offer 1.pdf");

  it("accepts the server-computed path", () => {
    expect(isExpectedDealPath(USER, FILE, SHA, "Offer 1.pdf", good)).toBe(true);
  });
  it("rejects another user's folder", () => {
    expect(isExpectedDealPath(OTHER_USER, FILE, SHA, "Offer 1.pdf", good)).toBe(false);
  });
  it("rejects a different deal file, hash or name", () => {
    expect(isExpectedDealPath(USER, "44444444-4444-4444-8444-444444444444", SHA, "Offer 1.pdf", good)).toBe(false);
    expect(isExpectedDealPath(USER, FILE, "cd".repeat(32), "Offer 1.pdf", good)).toBe(false);
    expect(isExpectedDealPath(USER, FILE, SHA, "Other.pdf", good)).toBe(false);
  });
  it("rejects traversal and invented paths", () => {
    expect(isExpectedDealPath(USER, FILE, SHA, "Offer 1.pdf", `${USER}/../${OTHER_USER}/x.pdf`)).toBe(false);
    expect(isExpectedDealPath(USER, FILE, SHA, "Offer 1.pdf", `${USER}/${FILE}/anything.pdf`)).toBe(false);
  });
  it("rejects a bad hash even when the path matches it", () => {
    const p = dealDocumentPath(USER, FILE, "not-a-hash-at-all-not-a-hash", "a.pdf");
    expect(isExpectedDealPath(USER, FILE, "not-a-hash-at-all-not-a-hash", "a.pdf", p)).toBe(false);
  });
});

describe("shared upload limits", () => {
  it("allows PDF and photos, not executables", () => {
    expect(ALLOWED_DEAL_DOC_MIME.has("application/pdf")).toBe(true);
    expect(ALLOWED_DEAL_DOC_MIME.has("image/heic")).toBe(true);
    expect(ALLOWED_DEAL_DOC_MIME.has("application/x-msdownload")).toBe(false);
  });
  it("caps at 50 MB and knows the Other type", () => {
    expect(MAX_DEAL_DOC_BYTES).toBe(50 * 1024 * 1024);
    expect(DEAL_DOC_TYPE_IDS.has("other")).toBe(true);
    expect(DEAL_DOC_TYPE_IDS.has("aps")).toBe(true);
  });
});

describe("inferDealDocMime", () => {
  it("keeps the type the browser reported", () => {
    expect(inferDealDocMime("scan.pdf", "application/pdf")).toBe("application/pdf");
    expect(inferDealDocMime("photo.jpg", "image/png")).toBe("image/png");
  });
  it("infers from the extension when the type is empty, ignoring case", () => {
    expect(inferDealDocMime("Offer.PDF", "")).toBe("application/pdf");
    expect(inferDealDocMime("a.doc", "")).toBe("application/msword");
    expect(inferDealDocMime("a.docx", "")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(inferDealDocMime("IMG_1.JPG", "")).toBe("image/jpeg");
    expect(inferDealDocMime("IMG_1.jpeg", "")).toBe("image/jpeg");
    expect(inferDealDocMime("a.png", "")).toBe("image/png");
    expect(inferDealDocMime("a.webp", "")).toBe("image/webp");
    expect(inferDealDocMime("IMG_2.HEIC", "")).toBe("image/heic");
    expect(inferDealDocMime("notes.txt", "")).toBe("text/plain");
  });
  it("uses the last extension and returns an allowed type for every mapping", () => {
    expect(inferDealDocMime("a.b.pdf", "")).toBe("application/pdf");
    for (const ext of ["pdf", "doc", "docx", "jpg", "jpeg", "png", "webp", "heic", "txt"]) {
      expect(ALLOWED_DEAL_DOC_MIME.has(inferDealDocMime(`x.${ext}`, ""))).toBe(true);
    }
  });
  it("falls back to the extension when the reported type is not allowed", () => {
    expect(inferDealDocMime("offer.docx", "application/octet-stream")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(inferDealDocMime("x.zip", "application/zip")).toBe("");
  });
  it("returns empty for unknown or missing extensions", () => {
    expect(inferDealDocMime("a.exe", "")).toBe("");
    expect(inferDealDocMime("noextension", "")).toBe("");
    expect(inferDealDocMime("trailingdot.", "")).toBe("");
  });
});
