/**
 * Microsoft Graph mail client: delta sync of Inbox and Sent Items,
 * attachment metadata, and mapping to the stored row shape.
 * The only writes save a reply as a draft in Outlook (create it, then set its
 * text). Agent Runway never sends mail; no function here sends, and a test
 * scans this folder and lib/mail to keep it so.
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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Plain text as HTML: escaped, each line break a <br>. */
function textToHtml(text: string): string {
  return escapeHtml(text).replace(/\r?\n/g, "<br>");
}

/**
 * Save a reply to one message as a DRAFT in Outlook. Graph's createReply puts
 * an empty reply (with the quoted original) in Drafts; nothing is sent. Our
 * text is then written above the quote with a PATCH of the draft's body, so
 * the text is HTML-escaped by us and never left to Graph's comment handling.
 * If that PATCH fails the empty draft is still returned (better than losing
 * it) and only the status is logged. Errors carry the status only, never the
 * response body, which could echo email content.
 *
 * With `opts.to` (a lead passed on by a service or a colleague) the same PATCH
 * addresses the draft to that one person instead: no cc, the subject when
 * given, and only our text (the quoted original is the notice, not theirs).
 * Here a failed PATCH would leave an empty draft addressed to the service or
 * colleague, so that draft is deleted (best effort) and the call throws.
 */
export async function createReplyDraft(
  accessToken: string,
  messageId: string,
  text: string,
  opts?: { to?: string; subject?: string }
): Promise<{ id: string; webLink: string | null }> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Prefer: IMMUTABLE_ID,
  };
  const res = await fetch(`${GRAPH}/me/messages/${encodeURIComponent(messageId)}/createReply`, {
    method: "POST",
    headers,
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS),
  });
  if (!res.ok) throw statusError(`Outlook draft create failed: ${res.status}`, res.status);
  const json = (await res.json()) as {
    id?: string;
    webLink?: string;
    body?: { contentType?: string; content?: string };
  };
  if (!json.id) throw statusError("Outlook draft create failed: no id", res.status);
  const draft = { id: json.id, webLink: json.webLink ?? null };
  const draftUrl = `${GRAPH}/me/messages/${encodeURIComponent(draft.id)}`;

  const to = opts?.to?.trim();
  let patchBody: Record<string, unknown>;
  if (to) {
    patchBody = {
      toRecipients: [{ emailAddress: { address: to } }],
      ccRecipients: [],
      ...(opts?.subject ? { subject: opts.subject } : {}),
      body: { contentType: "html", content: `<div>${textToHtml(text)}</div>` },
    };
  } else {
    const quoted = json.body?.content ?? "";
    const quotedHtml = json.body?.contentType?.toLowerCase() === "text" ? textToHtml(quoted) : quoted;
    patchBody = { body: { contentType: "html", content: `<div>${textToHtml(text)}</div><br>${quotedHtml}` } };
  }
  let patchStatus: number | null = null;
  try {
    const patch = await fetch(draftUrl, {
      method: "PATCH",
      headers,
      body: JSON.stringify(patchBody),
      signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS),
    });
    if (!patch.ok) {
      patchStatus = patch.status;
      console.warn("[mail-client] draft text update failed:", patch.status);
    }
  } catch {
    patchStatus = 0;
    console.warn("[mail-client] draft text update failed: no answer");
  }
  if (to && patchStatus !== null) {
    try {
      const del = await fetch(draftUrl, { method: "DELETE", headers, signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS) });
      if (!del.ok) console.warn("[mail-client] misaddressed draft delete failed:", del.status);
    } catch {
      console.warn("[mail-client] misaddressed draft delete failed: no answer");
    }
    // With no answer there is no status: the caller looks in Drafts before trying again.
    if (patchStatus === 0) throw new Error("Outlook draft address update failed: no answer");
    throw statusError(`Outlook draft address update failed: ${patchStatus}`, patchStatus);
  }
  return draft;
}

/**
 * Find an existing draft in a conversation (used before re-creating one).
 * A draft keeps its conversationId when its subject or recipients change
 * (assumed from Graph's behaviour, not documented), so a lead draft whose
 * subject was set is still found here.
 *
 * With `opts.to` (a draft that must go to one lead) only a draft addressed to
 * that person alone (no other to, no cc) is returned. Any other draft in the
 * conversation is the unaddressed or half-made one an earlier try left
 * (createReply answered too late, or the address update and its clean-up
 * both failed): it is deleted, best effort, and null is returned so a new one
 * is made. Errors carry the status only.
 */
export async function findDraftInConversation(
  accessToken: string,
  conversationId: string,
  opts?: { to?: string }
): Promise<{ id: string; webLink: string | null } | null> {
  const to = opts?.to?.trim().toLowerCase();
  const filter = `conversationId eq '${conversationId.replace(/'/g, "''")}'`;
  const url =
    `${GRAPH}/me/mailFolders/drafts/messages?$filter=${encodeURIComponent(filter)}` +
    (to ? `&$select=id,webLink,toRecipients,ccRecipients&$top=10` : `&$select=id,webLink&$top=1`);
  const headers = { Authorization: `Bearer ${accessToken}`, Prefer: IMMUTABLE_ID };
  const res = await fetch(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS),
  });
  if (!res.ok) throw statusError(`Outlook draft lookup failed: ${res.status}`, res.status);
  const json = (await res.json()) as {
    value?: Array<{ id: string; webLink?: string; toRecipients?: GraphRecipient[]; ccRecipients?: GraphRecipient[] }>;
  };
  const drafts = json.value ?? [];
  if (!to) {
    const first = drafts[0];
    return first ? { id: first.id, webLink: first.webLink ?? null } : null;
  }
  const onlyToLead = (d: (typeof drafts)[number]) => {
    const toList = addresses(d.toRecipients);
    return toList.length === 1 && toList[0] === to && addresses(d.ccRecipients).length === 0;
  };
  const good = drafts.find(onlyToLead);
  if (good) return { id: good.id, webLink: good.webLink ?? null };
  for (const d of drafts) {
    try {
      const del = await fetch(`${GRAPH}/me/messages/${encodeURIComponent(d.id)}`, {
        method: "DELETE",
        headers,
        signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS),
      });
      if (!del.ok) console.warn("[mail-client] misaddressed draft delete failed:", del.status);
    } catch {
      console.warn("[mail-client] misaddressed draft delete failed: no answer");
    }
  }
  return null;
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
