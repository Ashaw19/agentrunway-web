/**
 * Mail triage: skip rules and candidate matching. Pure functions, no I/O.
 */
import { isLeadNoticeSender } from "./lead-sources";
import { isNoticeOnlySender } from "./notice-senders";

export type DealRef = { pipelineDealId: string } | { transactionId: string };

export interface TriageMessage {
  folder: "inbox" | "sent";
  from_address: string | null;
  subject: string | null;
  body_text: string | null;
}

export interface MailDirectory {
  clients: { id: string; name: string; email: string | null }[];
  workContacts: { id: string; name: string; email: string | null; role: string }[];
  deals: { ref: DealRef; address: string; clientName: string | null }[];
}

const SIGNATURE_DOMAINS = [
  "authentisign.com",
  "transactiondesk.com",
  "docusign.net",
  "dotloop.com",
  "skyslope.com",
];
const NO_REPLY_LOCAL = /^(no-?reply|do-?not-?reply|notifications?|mailer-daemon|bounce)/i;
const REPLY_OR_FORWARD = /^\s*(re|fwd?)\s*:/i;

function norm(a: string | null | undefined): string {
  return (a ?? "").trim().toLowerCase();
}

function isSignatureSender(address: string): boolean {
  const domain = address.split("@")[1] ?? "";
  return SIGNATURE_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
}

/**
 * True for a system sender (no-reply local part, an e-signature domain, or a
 * notice-only service such as Touchbase): never a person's email.
 */
export function isSystemAddress(address: string | null): boolean {
  const a = (address ?? "").trim().toLowerCase();
  if (!a.includes("@")) return false;
  if (isNoticeOnlySender(a)) return true;
  const local = a.split("@")[0] ?? "";
  return NO_REPLY_LOCAL.test(local) || isSignatureSender(a);
}

export function skipReason(
  m: TriageMessage,
  ownAddresses: string[],
  knownSender = false,
): string | null {
  const subject = m.subject ?? "";
  const body = m.body_text ?? "";
  if (/^\s*agent runway test alert/i.test(subject) || body.includes("Open in Agent Runway")) {
    return "own_alert";
  }
  const from = norm(m.from_address);
  if (
    m.folder === "inbox" &&
    from &&
    ownAddresses.some((a) => norm(a) === from) &&
    !REPLY_OR_FORWARD.test(subject)
  ) {
    return "self";
  }
  // A lead notice or a notice-only service (unsubscribe footer, unknown or
  // no-reply sender) is never skipped: a lead, or a reminder that one came in.
  if (m.folder === "inbox" && (isLeadNoticeSender(from) || isNoticeOnlySender(from))) return null;
  if (from) {
    const local = from.split("@")[0] ?? "";
    if (NO_REPLY_LOCAL.test(local) && !isSignatureSender(from)) return "no_reply_sender";
  }
  // Inbox only: sent mail is the agent's own, even when it quotes a footer.
  if (
    m.folder === "inbox" &&
    /unsubscribe/i.test(body) &&
    !knownSender &&
    !(from && isSignatureSender(from))
  ) {
    return "newsletter";
  }
  return null;
}

export function isKnownSender(address: string | null, directory: MailDirectory): boolean {
  const a = norm(address);
  if (!a) return false;
  return (
    directory.clients.some((c) => norm(c.email) === a) ||
    directory.workContacts.some((c) => norm(c.email) === a)
  );
}

function dealPattern(address: string): RegExp | null {
  const m = address.trim().match(/^(\d+)\s+(\S+)/);
  if (!m) return null;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${esc(m[1])}\\s+${esc(m[2])}\\b`, "i");
}

export function matchCandidates(
  input: {
    from_address: string | null;
    to_addresses: string[];
    cc_addresses: string[];
    subject: string | null;
    body_text: string | null;
  },
  directory: MailDirectory,
): { clients: string[]; workContacts: string[]; deals: DealRef[] } {
  const addrs = new Set(
    [input.from_address, ...input.to_addresses, ...input.cc_addresses].map(norm).filter(Boolean),
  );
  const clients = new Set<string>();
  for (const c of directory.clients) if (c.email && addrs.has(norm(c.email))) clients.add(c.id);
  const workContacts = new Set<string>();
  for (const c of directory.workContacts) {
    if (c.email && addrs.has(norm(c.email))) workContacts.add(c.id);
  }
  const text = `${input.subject ?? ""}\n${input.body_text ?? ""}`;
  const seen = new Set<string>();
  const deals: DealRef[] = [];
  for (const d of directory.deals) {
    const re = dealPattern(d.address);
    if (!re || !re.test(text)) continue;
    const key = JSON.stringify(d.ref);
    if (seen.has(key)) continue;
    seen.add(key);
    deals.push(d.ref);
  }
  return { clients: [...clients], workContacts: [...workContacts], deals };
}
