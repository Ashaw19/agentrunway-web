/**
 * One save of an offer or a listing showing from the phone, through core's
 * writers (lib/offer-writers.ts). The form waits on it and sends once.
 *
 * With no connection nothing is kept for later: the form stays filled, with
 * the same row id, so trying again saves it once even if the first try did
 * land and only the reply was lost. A request left hanging on a weak signal
 * counts as no connection after SAVE_TIMEOUT_MS.
 */

import type { OfferWriteOutcome } from "@agent-runway/core/lib/offer-writers";
import type { WriteOutcome } from "@agent-runway/core/lib/record-writers";
import { whoIsWriting, type Writer } from "./signed-in-user";

/** Longest a save waits for an answer before it counts as no connection. */
export const SAVE_TIMEOUT_MS = 15_000;

export type OfferSaveResult =
  | { status: "saved"; outcome: OfferWriteOutcome }
  /** No connection: nothing was saved, the form stays as it is. */
  | { status: "offline" }
  | { status: "signed_out" }
  /** The writer said no: its message, in plain words. */
  | { status: "refused"; message: string };

export async function runOfferSave(
  write: (userId: string) => Promise<OfferWriteOutcome | WriteOutcome>,
  deps: { who?: () => Promise<Writer>; timeoutMs?: number } = {},
): Promise<OfferSaveResult> {
  const { userId, offline } = await (deps.who ?? whoIsWriting)();
  if (!userId) return { status: "signed_out" };
  if (offline) return { status: "offline" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), deps.timeoutMs ?? SAVE_TIMEOUT_MS);
  });
  try {
    const out = await Promise.race([write(userId), late]);
    if (out === "late" || out.offline) return { status: "offline" };
    if (!out.ok) return { status: "refused", message: out.message };
    return { status: "saved", outcome: out };
  } catch {
    // The writers never throw; a throw here is the request itself failing.
    return { status: "offline" };
  } finally {
    clearTimeout(timer);
  }
}
