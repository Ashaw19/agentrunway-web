/**
 * The file kept for a receipt that arrived by email (Andrew, 2026-12-11: every
 * business receipt saved in Agent Runway, so he keeps no emails and no folder).
 *
 * The email's own PDF or image attachment when it has one (the first
 * non-inline one of at most 10 MB). Otherwise, or when that download fails,
 * a PDF made from the email itself: who it is from, when it arrived, the
 * subject and the whole text, read from mail_messages. Stored in the
 * `receipts` bucket under the user's folder, which the bucket's policies
 * already limit to its owner.
 *
 * Server only. Logs carry ids and status codes, never the email's words.
 */
import { createElement as h } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { APP_TIME_ZONE } from "@agent-runway/core/lib/local-date";
import type { MailAttachmentMeta, MailMessage } from "@agent-runway/core/types/database";

export const MAX_RECEIPT_BYTES = 10 * 1024 * 1024;
/** The email text kept in a made PDF; receipts are short, newsletters are not. */
export const MAX_EMAIL_TEXT = 30_000;

export const EXT_BY_TYPE: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/heic": "heic",
  "image/webp": "webp",
};

export function mimeOf(contentType: string): string {
  return contentType.split(";")[0]!.trim().toLowerCase();
}

/** The first non-inline PDF or image of at most 10 MB, or null. */
export function pickAttachment(list: MailAttachmentMeta[] | null | undefined): MailAttachmentMeta | null {
  for (const a of list ?? []) {
    if (a.isInline) continue;
    if (!EXT_BY_TYPE[mimeOf(a.contentType ?? "")]) continue;
    if (!(a.size <= MAX_RECEIPT_BYTES)) continue;
    return a;
  }
  return null;
}

export function isAlreadyStored(err: { message?: string; statusCode?: string | number; status?: number }): boolean {
  const text = `${err.message ?? ""}`.toLowerCase();
  return String(err.statusCode ?? err.status ?? "") === "409" || text.includes("already exists") || text.includes("duplicate");
}

export interface ReceiptFile {
  bytes: Uint8Array;
  contentType: string;
  ext: string;
}

type EmailForPdf = Pick<MailMessage, "subject" | "from_name" | "from_address" | "received_at" | "body_text">;

/**
 * Text the PDF's built-in font can draw: common punctuation to ASCII, other
 * characters outside Latin-1 dropped, runs of blank lines kept to one.
 */
export function pdfSafeText(value: string | null | undefined): string {
  return (value ?? "")
    .normalize("NFKC")
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[–—−]/g, "-")
    .replace(/…/g, "...")
    // Odd spaces (no-break, thin, the narrow one clocks print before AM) are plain spaces.
    .replace(/[  -   　]/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[^\t\n\x20-\x7E\xA1-\xFF]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** "Thursday 11 December 2026, 9:55 AM Atlantic", or "" for no date. */
function receivedLine(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: APP_TIME_ZONE, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(d);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: APP_TIME_ZONE, hour: "numeric", minute: "2-digit", hour12: true }).format(d);
  return `${day}, ${time} Atlantic`;
}

/** What the made PDF says, in order. Pure. */
export function emailReceiptContent(vendor: string, email: EmailForPdf): { title: string; meta: string[]; body: string } {
  const from = [email.from_name?.trim(), email.from_address?.trim() ? `<${email.from_address.trim()}>` : ""].filter(Boolean).join(" ");
  const meta = [
    from ? `From: ${from}` : "",
    receivedLine(email.received_at) ? `Received: ${receivedLine(email.received_at)}` : "",
    email.subject?.trim() ? `Subject: ${email.subject.trim()}` : "",
    "Saved by Agent Runway from your email.",
  ]
    .filter(Boolean)
    .map(pdfSafeText);
  let body = pdfSafeText(email.body_text);
  if (body.length > MAX_EMAIL_TEXT) body = `${body.slice(0, MAX_EMAIL_TEXT)}\n\n[The rest of the email was left out.]`;
  return { title: pdfSafeText(`Receipt from ${vendor.trim() || "a vendor"}`), meta, body: body || "(This email had no text.)" };
}

/** A letter-size PDF of the email's receipt. */
export async function renderEmailReceiptPdf(content: { title: string; meta: string[]; body: string }): Promise<Uint8Array> {
  const { Document, Page, Text, View, StyleSheet, renderToBuffer } = await import("@react-pdf/renderer");
  const s = StyleSheet.create({
    page: { paddingTop: 48, paddingBottom: 48, paddingHorizontal: 54, fontSize: 10, fontFamily: "Helvetica", lineHeight: 1.4 },
    title: { fontSize: 15, fontFamily: "Helvetica-Bold", marginBottom: 10 },
    meta: { fontSize: 9, color: "#444444", marginBottom: 2 },
    rule: { borderBottomWidth: 0.75, borderBottomColor: "#999999", marginTop: 8, marginBottom: 12 },
    body: { fontSize: 10 },
  });
  const doc = h(
    Document,
    { title: content.title, creator: "Agent Runway", producer: "Agent Runway" },
    h(
      Page,
      { size: "LETTER", style: s.page, wrap: true },
      h(Text, { style: s.title }, content.title),
      ...content.meta.map((line, i) => h(Text, { key: `m${i}`, style: s.meta }, line)),
      h(View, { style: s.rule }),
      h(Text, { style: s.body }, content.body),
    ),
  );
  const buf = await renderToBuffer(doc as Parameters<typeof renderToBuffer>[0]);
  return new Uint8Array(buf);
}

export interface ReceiptFileInput {
  admin: SupabaseClient;
  userId: string;
  message: Pick<MailMessage, "id" | "graph_id" | "attachments">;
  vendor: string;
  graph: { getAttachmentBytes: (token: string, graphId: string, attachmentId: string) => Promise<{ bytes: Uint8Array }> };
  accessToken: () => Promise<string | null>;
  /**
   * When the email has an attachment that could not be read (no Outlook
   * token, a Graph error): false (the default) returns null so a later try
   * gets the real invoice; true settles for a PDF of the email.
   */
  fallbackWhenAttachmentFails?: boolean;
}

/**
 * The receipt's attachment, else (when it has none) a PDF of the email; null
 * when neither can be had, or when an attachment exists but could not be read
 * and fallbackWhenAttachmentFails is off.
 */
export async function receiptFileFor(input: ReceiptFileInput): Promise<ReceiptFile | null> {
  const att = pickAttachment(input.message.attachments);
  if (att) {
    try {
      const token = await input.accessToken();
      if (token) {
        const { bytes } = await input.graph.getAttachmentBytes(token, input.message.graph_id, att.id);
        if (bytes.length > 0 && bytes.length <= MAX_RECEIPT_BYTES) {
          const type = mimeOf(att.contentType);
          return { bytes, contentType: type, ext: EXT_BY_TYPE[type]! };
        }
      }
    } catch (err) {
      console.warn(`[receipt-file] attachment not read for ${input.message.id}: ${err instanceof Error ? err.name : "unknown"}`);
    }
    if (!input.fallbackWhenAttachmentFails) return null;
  }
  try {
    const { data, error } = await input.admin
      .from("mail_messages")
      .select("subject, from_name, from_address, received_at, body_text")
      .eq("id", input.message.id)
      .eq("user_id", input.userId)
      .maybeSingle();
    if (error || !data) return null;
    const bytes = await renderEmailReceiptPdf(emailReceiptContent(input.vendor, data as EmailForPdf));
    return { bytes, contentType: "application/pdf", ext: "pdf" };
  } catch (err) {
    console.warn(`[receipt-file] email PDF not made for ${input.message.id}: ${err instanceof Error ? err.name : "unknown"}`);
    return null;
  }
}

/** Stores the file at `<user>/<name>.<ext>`; the path, or null on failure. An existing file counts as stored. */
export async function storeReceiptFile(admin: SupabaseClient, userId: string, name: string, file: ReceiptFile): Promise<string | null> {
  const path = `${userId}/${name}.${file.ext}`;
  try {
    const { error } = await admin.storage
      .from("receipts")
      .upload(path, file.bytes, { contentType: file.contentType, cacheControl: "3600", upsert: false });
    if (error && !isAlreadyStored(error as { message?: string; statusCode?: string | number })) {
      console.warn(`[receipt-file] upload failed for ${name}: ${(error as { statusCode?: string | number }).statusCode ?? "refused"}`);
      return null;
    }
    return path;
  } catch (err) {
    console.warn(`[receipt-file] upload threw for ${name}: ${err instanceof Error ? err.name : "unknown"}`);
    return null;
  }
}
