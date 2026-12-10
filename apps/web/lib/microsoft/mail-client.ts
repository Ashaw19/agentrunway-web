/**
 * Microsoft Graph mail client (read-only): delta sync of Inbox and Sent Items,
 * attachment metadata, and mapping to the stored row shape.
 * Agent Runway never sends mail; nothing here calls /send or /sendMail.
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
      Prefer: 'outlook.body-content-type="text", odata.maxpagesize=50',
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
    { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) throw await graphError("Outlook attachments", res);
  const json = (await res.json()) as { value?: GraphAttachmentMeta[] };
  return json.value ?? [];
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
    body_text: m.body?.content != null ? stripControlChars(m.body.content).slice(0, MAX_BODY_CHARS) : null,
    has_attachments: m.hasAttachments ?? false,
  };
}
