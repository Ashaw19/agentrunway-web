/**
 * Flight Crew changes that wait for a yes, confirmed on the phone.
 *
 * The chat stream sends each one as a `b:` event (tool, args, what it will
 * do). It shows as a card with Confirm and Cancel; Confirm posts the same
 * tool call to /api/chat/approve, the route the website's card uses. `args`
 * go back exactly as they came: an undo carries a fingerprint the server
 * checks.
 *
 * A card is answered once. `running` is saved before the request leaves, so
 * a card caught mid-request when the app closed comes back as `unsure`, never
 * as one that can be tapped again. No answer, or a server error, is `unsure`
 * too: the change may have saved, and repeating it could save it twice. Only
 * an answer that came before the tool ran (a 4xx) puts the card back.
 */

import { isUnsureWrite, UNSURE_WRITE_COPY } from "@agent-runway/core/lib/unsure-write";

const API_URL = process.env.EXPO_PUBLIC_API_URL ?? "https://agentrunway.ca";

/** One change waiting for a yes, as the stream sends it. */
export interface ApprovalRequest {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  description: string;
}

export type ApprovalStatus = "waiting" | "running" | "done" | "cancelled" | "unsure";

export interface Approval extends ApprovalRequest {
  status: ApprovalStatus;
  /** What the tool answered (`done`). */
  result?: string;
}

export interface ConfirmDeps {
  getToken(): Promise<string | null>;
  fetchFn: typeof fetch;
}

export type ConfirmOutcome =
  | { status: "done"; result: string }
  | { status: "unsure" }
  /** The server turned it down before running it: the card can be tapped again. */
  | { status: "waiting"; message: string };

export async function confirmApproval(a: ApprovalRequest, deps: ConfirmDeps): Promise<ConfirmOutcome> {
  let token: string | null = null;
  try {
    token = await deps.getToken();
  } catch {
    // Nothing was sent.
  }
  if (!token) return { status: "waiting", message: "Your sign-in has expired. Sign in again, then confirm the change." };

  try {
    const res = await deps.fetchFn(`${API_URL}/api/chat/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ toolName: a.toolName, args: a.args, toolCallId: a.toolCallId }),
    });
    if (res.status >= 400 && res.status < 500) {
      return {
        status: "waiting",
        message: res.status === 401
          ? "Your sign-in has expired. Sign in again, then confirm the change."
          : "Agent Runway couldn't start this change, so nothing was saved.",
      };
    }
    if (!res.ok) return { status: "unsure" };
    const body = (await res.json()) as { result?: unknown } | null;
    if (typeof body?.result !== "string" || isUnsureWrite(body.result)) return { status: "unsure" };
    return { status: "done", result: body.result };
  } catch {
    return { status: "unsure" };
  }
}

/** A saved card as it comes back after a restart: one caught mid-request can't be tapped again. */
export function settleSaved(a: Approval): Approval {
  return a.status === "running" ? { ...a, status: "unsure" } : a;
}

/** A tool ticks a change it made ("✓ …"). Without a tick, its answer says why it didn't. */
export function changeWasMade(a: Approval): boolean {
  return a.status === "done" && /^[✓✅]/m.test(a.result ?? "");
}

/** A tool's answer as the card shows it: "**CRM** (/crm)" is a website link the phone can't open. */
export function resultText(result: string): string {
  return result.replace(/\*\*([^*]+)\*\*\s*\(\/[\w/.?=&-]+\)/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/^[✓✅]\s*/gm, "").trim();
}

/**
 * What Flight Crew is told about a card on the next turn, in the website's
 * own shape (components/ai-chat.tsx serializeMessageForAI), so it knows what
 * ran, with which args, and what didn't.
 */
export function approvalWireText(a: Approval): string {
  let args: string;
  try {
    args = JSON.stringify(a.args);
  } catch {
    args = "{}";
  }
  if (args.length > 600) args = args.slice(0, 600) + "…";
  switch (a.status) {
    case "done":
      return `[Flight Crew called ${a.toolName} (user approved). Args: ${args}. Result: ${(a.result ?? "").slice(0, 800)}]\n\n${a.result ?? ""}`;
    case "cancelled":
      return `[Flight Crew proposed ${a.toolName} (user denied — no action taken). Args: ${args}]\n\nCancelled.`;
    case "running":
    case "unsure":
      return `[Flight Crew called ${a.toolName} (user approved), but no answer came back, so it may or may not have been saved. Args: ${args}. Look for it (search for the record, or read AI activity) before calling it again.]\n\n${UNSURE_WRITE_COPY}`;
    case "waiting":
      return `[Flight Crew proposed ${a.toolName}. The user hasn't tapped Confirm or Cancel on its card yet — no action taken. Args: ${args}]`;
  }
}
