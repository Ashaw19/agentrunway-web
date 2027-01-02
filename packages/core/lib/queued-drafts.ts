/**
 * Taking a drafted message off Flight Control's list (outreach_queue), and
 * marking its person contacted another way.
 *
 * Found 2027-01-02: the agent had texted someone on their birthday, and the
 * only way to clear the birthday email was Skip, which logged nothing. Skip
 * also only set the draft to "skipped": the next scan deletes skipped drafts
 * and drafts the same one again. So both also write the occurrence's skip
 * (flight_control_dismissals), which every scan honours.
 *
 * One writer for the phone, the web and Flight Crew. Relative imports only:
 * the MCP build copies packages/core into Deno.
 */

import { CONSENT_LAPSING_TYPE } from "./suggestion-dismissals";
import type { DbClient } from "./db-client";
import { writeContactActivity, writeSuggestionSkip, type WriteOutcome } from "./record-writers";

/** How someone was reached. "meeting" is in person. */
export type ContactedHow = "text" | "call" | "meeting" | "email";

export interface QueuedDraft {
  id: string;
  client_id: string | null;
  opportunity_type: string;
  trigger_date: string;
  channel?: string | null;
}

const QUEUE = "outreach_queue";
const WAITING = ["draft", "ready"];
/** A text the agent asked for. No scan makes these, so there is nothing to keep from coming back. */
const ASKED_FOR_TEXT = "text_message";

const failed = (message: string): WriteOutcome => ({ ok: false, message });

async function markSkipped(db: DbClient, userId: string, ids: readonly string[]): Promise<boolean> {
  if (ids.length === 0) return true;
  const { error } = await db.from(QUEUE).update({ status: "skipped" }).eq("user_id", userId).in("id", [...ids]).in("status", WAITING);
  if (error) console.error("[queued-drafts] draft not taken off:", error.code ?? "", error.message);
  return !error;
}

/** Skip a draft: off the list, and not drafted again for the same occasion. */
export async function skipQueuedDraft(db: DbClient, userId: string, draft: QueuedDraft): Promise<WriteOutcome> {
  try {
    if (draft.client_id && draft.opportunity_type !== ASKED_FOR_TEXT) {
      const skip = await writeSuggestionSkip(db, userId, {
        client_id: draft.client_id, opportunity_type: draft.opportunity_type, trigger_date: draft.trigger_date,
      });
      if (!skip.ok) return skip;
    }
    return (await markSkipped(db, userId, [draft.id])) ? { ok: true, message: "Draft skipped." } : failed("Couldn't take the draft off the list.");
  } catch (err) {
    return failed(err instanceof Error ? err.message : "Couldn't take the draft off the list.");
  }
}

export interface DraftContact {
  how: ContactedHow;
  /** The day it happened (YYYY-MM-DD). */
  day: string;
  clientName: string;
  /** What it was about ("Birthday"), kept on their history. */
  about?: string;
}

/**
 * They were reached another way: logs it on the day it happened, then takes
 * the draft off. The activity carries the draft's id, so trying again after a
 * dropped connection never logs it twice.
 *
 * A consent notice comes back: reaching someone is not a yes, and only the
 * agent records one.
 */
export async function contactedInsteadOfDraft(
  db: DbClient,
  userId: string,
  draft: QueuedDraft,
  contact: DraftContact,
  today: string,
): Promise<WriteOutcome> {
  if (!draft.client_id) return failed("This draft has no client to log it on.");
  if (contact.day > today) return failed("That day hasn't happened yet.");
  const logged = await writeContactActivity(db, userId, {
    clientId: draft.client_id,
    clientName: contact.clientName,
    type: contact.how,
    description: contact.about ?? "",
    activityDate: contact.day === today ? undefined : contact.day,
  }, today, { id: draft.id });
  if (!logged.ok) return logged;
  const off = draft.opportunity_type === CONSENT_LAPSING_TYPE
    ? { ok: await markSkipped(db, userId, [draft.id]) }
    : await skipQueuedDraft(db, userId, draft);
  return off.ok ? logged : failed("It's logged, but the draft is still on your list. Try again to take it off.");
}

/** Reasons the 14-day hold after a contact doesn't cover, so the occasion itself is skipped. */
const NOT_HELD_BY_CONTACT: readonly string[] = ["birthday", "condition_firming"];

/**
 * After a contact is logged from a suggestion card: the message drafted for
 * the same reason goes too. A consent request stays: a contact is not a yes.
 */
export async function clearDraftsForReason(
  db: DbClient,
  userId: string,
  reason: { client_id: string; opportunity_type: string },
): Promise<void> {
  if (reason.opportunity_type === CONSENT_LAPSING_TYPE) return;
  try {
    const { data, error } = await db
      .from(QUEUE)
      .select("id, client_id, opportunity_type, trigger_date")
      .eq("user_id", userId)
      .eq("client_id", reason.client_id)
      .eq("opportunity_type", reason.opportunity_type)
      .in("status", WAITING);
    if (error) {
      console.error("[queued-drafts] drafts not read:", error.message);
      return;
    }
    const drafts = (data ?? []) as QueuedDraft[];
    if (NOT_HELD_BY_CONTACT.includes(reason.opportunity_type)) {
      for (const d of drafts) await skipQueuedDraft(db, userId, d);
    } else {
      await markSkipped(db, userId, drafts.map((d) => d.id));
    }
  } catch (err) {
    console.error("[queued-drafts] drafts not cleared:", err instanceof Error ? err.message : "unknown");
  }
}
