/**
 * The phone app's reading of /api/mobile/outreach/text-check, the server's
 * last-moment CASL check before iOS Messages opens with a queued text, or
 * Outlook with a queued email (consent ledger, 00183). Pure.
 *
 * Fails closed: no answer (offline, a timeout, a server error) means the
 * message isn't opened.
 */

export type QueuedMessageKind = "text" | "email";

export type TextCheckOutcome =
  | { send: true }
  | { send: false; removeFromQueue: boolean; title: string; message: string };

/**
 * `status` is the HTTP status, or null when the request never got an
 * answer. `body` is the parsed JSON (anything).
 */
export function textCheckOutcome(status: number | null, body: unknown, kind: QueuedMessageKind = "text"): TextCheckOutcome {
  const b = (body && typeof body === "object" ? body : {}) as { ok?: unknown; code?: unknown; error?: unknown };
  if (status !== null && status >= 200 && status < 300 && b.ok === true) return { send: true };
  const error = typeof b.error === "string" && b.error.trim() ? b.error : null;
  const code = typeof b.code === "string" ? b.code : null;
  if (code === "NO_CONSENT") {
    return { send: false, removeFromQueue: true, title: "Call instead", message: error ?? `This client's consent doesn't cover this ${kind} anymore.` };
  }
  if (code === "NOT_FOUND" || code === "NOT_QUEUED") {
    return { send: false, removeFromQueue: true, title: "Not on your list", message: error ?? `This ${kind} isn't waiting to be sent anymore.` };
  }
  return {
    send: false,
    removeFromQueue: false,
    title: "Couldn't check consent",
    message: status === null
      ? `Agent Runway checks the client's consent before it opens the ${kind}. Check your connection and try again.`
      : error ?? `Agent Runway couldn't check the client's consent for this ${kind}. Try again in a moment.`,
  };
}
