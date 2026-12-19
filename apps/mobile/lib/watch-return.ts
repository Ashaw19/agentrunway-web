/**
 * Waits for the agent to leave for another app and come back. Start it before
 * opening the other app. If the phone never leaves (the other app's prompt
 * was cancelled, say), `back` resolves after STAYED_MS, so nobody waits on a
 * trip that didn't happen. Plain over AppState, so it can be tested.
 */

/** How long the app may stay in front before the trip counts as not made. */
export const STAYED_MS = 4_000;

export interface AppStateLike {
  addEventListener(type: "change", listener: (state: string) => void): { remove(): void };
}

export function watchReturn(appState: AppStateLike): { back: Promise<void>; stop(): void } {
  let done: () => void = () => {};
  const back = new Promise<void>((resolve) => { done = resolve; });
  let away = false;
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(finish, STAYED_MS);
  const sub = appState.addEventListener("change", (state) => {
    if (state === "background") {
      away = true;
      clearTimeout(timer);
    } else if (state === "inactive") {
      clearTimeout(timer); // a prompt is up, or the app is on its way out
    } else if (state === "active") {
      if (away) finish();
      else {
        clearTimeout(timer);
        timer = setTimeout(finish, STAYED_MS);
      }
    }
  });
  function finish() {
    clearTimeout(timer);
    sub.remove();
    done();
  }
  return { back, stop: finish };
}
