/**
 * Undoing one email's changes from the morning list, shared by web and phone.
 * An entry's parts are undone one after another in the order the list built
 * (expense, memory, timeline, deal, people, client); the first refusal stops
 * the run and its message is shown. Pure: the caller supplies the request.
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

/**
 * Posts each undo in order. "already" counts as done. Stops at the first
 * result that is not ok and returns its message; on success the message is null.
 */
export async function runUndoSequence(
  ids: string[],
  postUndo: (id: string) => Promise<UndoPostResult>,
): Promise<{ ok: boolean; done: number; message: string | null }> {
  let done = 0;
  for (const id of ids) {
    let result: UndoPostResult;
    try {
      result = await postUndo(id);
    } catch {
      return { ok: false, done, message: "Couldn't undo that. Try again." };
    }
    if (!result.ok && result.status !== "already") {
      return { ok: false, done, message: result.message };
    }
    done += 1;
  }
  return { ok: true, done, message: null };
}
