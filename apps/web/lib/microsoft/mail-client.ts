/**
 * Microsoft Graph mail client: delta sync of Inbox and Sent Items,
 * attachment metadata, and mapping to the stored row shape.
 * The only write is saving a reply as a draft in Outlook. Agent Runway never
 * sends mail; no function here sends, and a test scans this file to keep it so.
 */

import type { MailFolder, MailMessage } from "@agent-runway/core/types/database";

const GRAPH = "https://graph.microsoft.com/v1.0";
const MAX_BODY_CHARS = 20000;
const SELECT = "id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,hasAttachments,body";

type GraphRecipient = { emailAddress: { address?: string; name?: string } };

export type GraphMessage = {
  id: string;
  conversationId?: string;
  subject?: string;
  from?: GraphRecipient;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  receivedDateTime: string;
  hasAttachments?: boolean;
  body?: { contentType: string; content: string };
  "@removed"?: unknown;
};

export type GraphAttachmentMeta = {
  id: string;
  name: string;
  contentType: string;
  size: number;
  isInline: boolean;
};

async function graphError(label: string, res: Response): Promise<Error> {
  const text = await res.text().catch(() => "");
  const err = new Error(`${label} failed: ${res.status} ${text}`);
  (err as Error & { status: number }).status = res.status;
  return err;
}

/**
 * Immutable ids stay the same when a message moves folders, so the stored
 * graph_id and the attachment lookups keep pointing at the same message.
 */
const IMMUTABLE_ID = 'IdType="ImmutableId"';

const FOLDER_PATH: Record<MailFolder, string> = { inbox: "inbox", sent: "sentitems" };

export async function deltaPage(
  accessToken: string,
  opts: { folder: MailFolder; deltaLink?: string | null; since?: Date }
): Promise<{ messages: GraphMessage[]; nextLink?: string; deltaLink?: string }> {
  let url = opts.deltaLink;
  if (!url) {
    const since = (opts.since ?? new Date()).toISOString();
    url =
      `${GRAPH}/me/mailFolders/${FOLDER_PATH[opts.folder]}/messages/delta` +
      `?$select=${SELECT}&$filter=${encodeURIComponent(`receivedDateTime ge ${since}`)}`;
  }
  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Prefer: `outlook.body-content-type="text", odata.maxpagesize=50, ${IMMUTABLE_ID}`,
    },
  });
  if (!res.ok) throw await graphError("Outlook mail delta", res);
  const json = (await res.json()) as {
    value?: GraphMessage[];
    "@odata.nextLink"?: string;
    "@odata.deltaLink"?: string;
  };
  return {
    messages: (json.value ?? []).filter((m) => !("@removed" in m)),
    nextLink: json["@odata.nextLink"],
    deltaLink: json["@odata.deltaLink"],
  };
}

export async function listAttachments(
  accessToken: string,
  messageId: string
): Promise<GraphAttachmentMeta[]> {
  const res = await fetch(
    `${GRAPH}/me/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,contentType,size,isInline`,
    { method: "GET", headers: { Authorization: `Bearer ${accessToken}`, Prefer: IMMUTABLE_ID } }
  );
  if (!res.ok) throw await graphError("Outlook attachments", res);
  const json = (await res.json()) as { value?: GraphAttachmentMeta[] };
  return json.value ?? [];
}

const SEARCH_SELECT = `${SELECT},parentFolderId`;
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/**
 * Search the whole mailbox ($search cannot be combined with $orderby, so the
 * order is Graph's relevance order). The query is wrapped in double quotes
 * with any inner double quotes removed.
 */
export async function searchMessages(
  accessToken: string,
  query: string,
  opts: { maxResults?: number } = {}
): Promise<Array<GraphMessage & { parentFolderId?: string }>> {
  const maxResults = opts.maxResults ?? 250;
  const phrase = `"${query.replace(/"/g, "")}"`;
  let url: string | undefined =
    `${GRAPH}/me/messages?$search=${encodeURIComponent(phrase)}` +
    `&$select=${SEARCH_SELECT}&$top=50`;
  const out: Array<GraphMessage & { parentFolderId?: string }> = [];
  while (url && out.length < maxResults) {
    const res: Response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Prefer: `outlook.body-content-type="text", ${IMMUTABLE_ID}`,
        ConsistencyLevel: "eventual",
      },
    });
    if (!res.ok) throw await graphError("Outlook mail search", res);
    const json = (await res.json()) as {
      value?: Array<GraphMessage & { parentFolderId?: string }>;
      "@odata.nextLink"?: string;
    };
    out.push(...(json.value ?? []));
    url = json["@odata.nextLink"];
  }
  return out.slice(0, maxResults);
}

/** Download one attachment's raw bytes. Refuses anything over 50 MB. */
export async function getAttachmentBytes(
  accessToken: string,
  messageId: string,
  attachmentId: string
): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  const res = await fetch(
    `${GRAPH}/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/$value`,
    { method: "GET", headers: { Authorization: `Bearer ${accessToken}`, Prefer: IMMUTABLE_ID } }
  );
  if (!res.ok) throw await graphError("Outlook attachment download", res);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES) {
    throw new Error("Outlook attachment download refused: attachment too large");
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new Error("Outlook attachment download refused: attachment too large");
  }
  return { bytes, contentType: res.headers.get("content-type") };
}

const DRAFT_TIMEOUT_MS = 15_000;

function statusError(message: string, status: number): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

/**
 * Save a reply to one message as a DRAFT in Outlook (Graph createReply puts it
 * in Drafts; nothing is sent). The error carries the status only, never the
 * response body, which could echo email content.
 */
export async function createReplyDraft(
  accessToken: string,
  messageId: string,
  text: string
): Promise<{ id: string; webLink: string | null }> {
  const res = await fetch(`${GRAPH}/me/messages/${encodeURIComponent(messageId)}/createReply`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ comment: text }),
    signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS),
  });
  if (!res.ok) throw statusError(`Outlook draft create failed: ${res.status}`, res.status);
  const json = (await res.json()) as { id: string; webLink?: string };
  return { id: json.id, webLink: json.webLink ?? null };
}

/** Find an existing draft in a conversation (used before re-creating one). */
export async function findDraftInConversation(
  accessToken: string,
  conversationId: string
): Promise<{ id: string; webLink: string | null } | null> {
  const filter = `conversationId eq '${conversationId.replace(/'/g, "''")}'`;
  const url =
    `${GRAPH}/me/mailFolders/drafts/messages?$filter=${encodeURIComponent(filter)}` +
    `&$select=id,webLink&$top=1`;
  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS),
  });
  if (!res.ok) throw statusError(`Outlook draft lookup failed: ${res.status}`, res.status);
  const json = (await res.json()) as { value?: Array<{ id: string; webLink?: string }> };
  const first = json.value?.[0];
  return first ? { id: first.id, webLink: first.webLink ?? null } : null;
}

/**
 * Postgres text can't hold NUL, and other C0 controls are noise. Keep tab,
 * newline and carriage return.
 */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

export function stripControlChars<T extends string | null | undefined>(s: T): T {
  return (s == null ? s : s.replace(CONTROL_CHARS, "")) as T;
}

function addresses(list?: GraphRecipient[]): string[] {
  return (list ?? [])
    .map((r) => r.emailAddress?.address?.trim().toLowerCase())
    .filter((a): a is string => !!a);
}

/**
 * Cut to at most `max` UTF-16 units without leaving half of a surrogate pair
 * (an emoji split at the cut would store an invalid character).
 */
export function trimBody(s: string, max: number = MAX_BODY_CHARS): string {
  if (s.length <= max) return s;
  const code = s.charCodeAt(max - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? max - 1 : max;
  return s.slice(0, end);
}

export function toStoredMessage(
  m: GraphMessage,
  folder: MailFolder
): Pick<
  MailMessage,
  | "graph_id" | "conversation_id" | "folder" | "from_address" | "from_name"
  | "to_addresses" | "cc_addresses" | "subject" | "received_at" | "body_text" | "has_attachments"
> {
  return {
    graph_id: m.id,
    conversation_id: m.conversationId ?? null,
    folder,
    from_address: m.from?.emailAddress?.address?.trim().toLowerCase() || null,
    from_name: stripControlChars(m.from?.emailAddress?.name ?? null),
    to_addresses: addresses(m.toRecipients),
    cc_addresses: addresses(m.ccRecipients),
    subject: stripControlChars(m.subject ?? null),
    received_at: m.receivedDateTime,
    body_text: m.body?.content != null ? trimBody(stripControlChars(m.body.content)) : null,
    has_attachments: m.hasAttachments ?? false,
  };
}
