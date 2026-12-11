/**
 * Undoing one email's changes from the morning list, shared by web and phone.
 * An entry's parts are undone one after another in the order the list built
 * (expense, memory, timeline, deal, people, client); the first refusal stops
 * the run and its message is shown, saying how far it got when some parts
 * were undone ("Undid 2 of 3 changes from this email. Stopped: ..."). Pure:
 * the caller supplies the request.
 */

import type { MorningEmailEntry } from "./morning-list-types";

export interface UndoPostResult {
  ok: boolean;
  status: string;
  message: string;
}

/** The tool_call_ids to undo for one email, in undo order. */
export function undoSequence(entry: MorningEmailEntry): string[] {
  return [...entry.undoParts];
}

const NOTHING_UNDONE = /^\s*Nothing was undone[\s.,:;!]*/i;

/**
 * "Undid 2 of 3 changes from this email. Stopped: <reason>", the reason
 * without its "Nothing was undone" lead-in (some parts were undone). With no
 * reason left, the first sentence alone.
 */
export function partialUndoMessage(done: number, total: number, reason: string): string {
  const head = `Undid ${done} of ${total} changes from this email.`;
  const why = reason.replace(NOTHING_UNDONE, "").trim();
  return why ? `${head} Stopped: ${why}` : head;
}

/**
 * Posts each undo in order. "already" counts as done. Stops at the first
 * result that is not ok and returns its message (partialUndoMessage once
 * some were undone); on success the message is null.
 */
export async function runUndoSequence(
  ids: string[],
  postUndo: (id: string) => Promise<UndoPostResult>,
): Promise<{ ok: boolean; done: number; message: string | null }> {
  let done = 0;
  const stopped = (reason: string) => ({ ok: false, done, message: done > 0 ? partialUndoMessage(done, ids.length, reason) : reason });
  for (const id of ids) {
    let result: UndoPostResult;
    try {
      result = await postUndo(id);
    } catch {
      return stopped("Couldn't undo that. Try again.");
    }
    if (!result.ok && result.status !== "already") {
      return stopped(result.message);
    }
    done += 1;
  }
  return { ok: true, done, message: null };
}
