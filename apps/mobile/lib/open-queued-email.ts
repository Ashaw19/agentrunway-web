/**
 * Opening a queued email: Flight Control's Emails tab. Agent Runway never
 * sends email. The draft opens in Outlook (or the phone's mail app) and goes
 * only when the agent taps Send there.
 *
 *   1  an address to write to
 *   2  CASL: the server's last-moment check (/api/mobile/outreach/text-check,
 *      channel "email") before anything opens. Anything but a clear yes keeps
 *      the draft here (fails closed); a refusal that means it can't go takes
 *      it off the phone's queue.
 *   3  Outlook opens with the draft filled in; without Outlook, the phone's
 *      own mail app does.
 *   4  Neither app says whether the email went, so the agent is asked on
 *      coming back. Yes: the draft is marked sent. The email itself reaches
 *      the client's timeline through the Outlook sync, so nothing is logged
 *      here (it would be there twice). No: the draft stays.
 *
 * Plain function over its dependencies, so lib/__tests__ can run it; the app
 * passes the real ones (lib/queued-email-deps.ts).
 */

import { textCheckOutcome } from "@agent-runway/core/lib/queued-text-check";
import type { OutreachItem } from "../stores/data-store";

const API_URL = process.env.EXPO_PUBLIC_API_URL ?? "https://agentrunway.ca";

/** The queue row's parts this reads. */
export type QueuedEmail = Pick<OutreachItem, "id" | "final_subject" | "ai_subject" | "final_body" | "ai_body" | "clients">;

export type OpenQueuedEmailResult = "sent" | "not_sent" | "refused" | "failed";

export interface OpenQueuedEmailDeps {
  /** The signed-in user's access token, or null. */
  getToken(): Promise<string | null>;
  fetchFn: typeof fetch;
  /** Linking.openURL: rejects when no app takes the link. */
  openUrl(url: string): Promise<unknown>;
  /** Starts watching for the agent leaving the app; `back` resolves once they return. */
  watchReturn(): { back: Promise<void>; stop(): void };
  /** Marks the draft sent and takes it off the list. */
  markSent(id: string): Promise<boolean>;
  alert(title: string, message: string): void;
  ask(title: string, message: string, yes: string, no: string): Promise<boolean>;
  dropFromQueue(id: string): void;
}

/** The links that open a draft, first choice first: the Outlook app, then the phone's mail app. */
export function emailDraftUrls(to: string, subject: string, body: string): string[] {
  const q = `subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  return [
    `ms-outlook://compose?to=${encodeURIComponent(to)}&${q}`,
    `mailto:${encodeURIComponent(to).replace(/%40/g, "@")}?${q}`,
  ];
}

async function checkConsent(id: string, deps: OpenQueuedEmailDeps): Promise<{ status: number | null; body: unknown }> {
  try {
    const token = await deps.getToken();
    if (!token) return { status: null, body: null };
    const res = await deps.fetchFn(`${API_URL}/api/mobile/outreach/text-check`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ outreach_id: id, channel: "email" }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch {
    return { status: null, body: null };
  }
}

export async function openQueuedEmail(item: QueuedEmail, deps: OpenQueuedEmailDeps): Promise<OpenQueuedEmailResult> {
  const name = item.clients?.name ?? "this client";
  const to = item.clients?.email?.trim();
  if (!to) {
    deps.alert("No Email Address", `${name} doesn't have an email address on file. Add one in Clients first.`);
    return "failed";
  }

  const { status, body: answer } = await checkConsent(item.id, deps);
  const check = textCheckOutcome(status, answer, "email");
  if (!check.send) {
    if (check.removeFromQueue) deps.dropFromQueue(item.id);
    deps.alert(check.title, check.message);
    return "refused";
  }

  const urls = emailDraftUrls(to, item.final_subject || item.ai_subject || "", item.final_body || item.ai_body || "");
  const watch = deps.watchReturn();
  let opened = false;
  for (const url of urls) {
    try {
      await deps.openUrl(url);
      opened = true;
      break;
    } catch {
      // No app for this link: try the next.
    }
  }
  if (!opened) {
    watch.stop();
    deps.alert("Your Email App Didn't Open", `The draft is still here. ${name}'s address is ${to}.`);
    return "failed";
  }

  await watch.back;
  const went = await deps.ask("Did You Send the Email?", `If you sent the email to ${name}, it comes off this list.`, "Yes, Sent", "Not Sent");
  if (!went) return "not_sent";
  if (!(await deps.markSent(item.id))) {
    deps.alert("Still on Your List", `Agent Runway couldn't take the email to ${name} off this list. If you've sent the email, tap Skip to take it off the list.`);
  }
  return "sent";
}
