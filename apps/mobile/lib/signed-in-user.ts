/**
 * Who is signed in, for a write, with or without a connection.
 *
 * auth.getUser() asks the server, so with no signal it answered "nobody" and
 * every save stopped there without a word (found 2026-12-18). getSession()
 * reads the phone, but once the hour-long token has run out it tries to renew
 * it first: with no signal that takes up to 30 seconds, then also answers
 * "nobody". So the id is kept on the phone while someone is signed in
 * (auth-context sets and clears it), and used when the session can't be read
 * in time. The database still checks every write when it is sent.
 */
import { storage } from "./mmkv";
import { supabase } from "./supabase";

const LAST_USER_KEY = "signed_in_user_id";
/** Longest a save waits for the session before going by the saved id. */
export const SESSION_WAIT_MS = 2_500;

export function rememberSignedInUser(userId: string | null): void {
  try {
    if (userId) storage.set(LAST_USER_KEY, userId);
    else storage.delete(LAST_USER_KEY);
  } catch {
    // Storage off: saves still work while the session itself can be read.
  }
}

/** True for auth's "couldn't reach the server": the sign-in is still good. */
export function isAuthOffline(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { name, message } = err as { name?: string; message?: string };
  return name === "AuthRetryableFetchError" || /network|fetch|timed? ?out|offline/i.test(message ?? "");
}

export interface Writer {
  /** Null when nobody is signed in. */
  userId: string | null;
  /** The session couldn't be renewed: there is no connection to write over. */
  offline: boolean;
}

export async function whoIsWriting(): Promise<Writer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), SESSION_WAIT_MS);
  });
  try {
    const answer = await Promise.race([supabase.auth.getSession(), late]);
    if (answer !== "late") {
      const userId = answer.data.session?.user?.id ?? null;
      if (userId) return { userId, offline: false };
      if (!isAuthOffline(answer.error)) return { userId: null, offline: false };
    }
  } catch (err) {
    if (!isAuthOffline(err)) return { userId: null, offline: false };
  } finally {
    clearTimeout(timer);
  }
  return { userId: storage.getString(LAST_USER_KEY) ?? null, offline: true };
}

/** The signed-in user's id, from the phone. */
export async function signedInUserId(): Promise<string | null> {
  return (await whoIsWriting()).userId;
}
