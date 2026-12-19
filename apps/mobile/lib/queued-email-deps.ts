/** The app's real dependencies for openQueuedEmail (lib/open-queued-email.ts). */

import { AppState, Linking } from "react-native";
import { useDataStore } from "../stores/data-store";
import type { OpenQueuedEmailDeps } from "./open-queued-email";
import { queuedTextDeps } from "./queued-text-deps";
import { watchReturn } from "./watch-return";

export function queuedEmailDeps(): OpenQueuedEmailDeps {
  const shared = queuedTextDeps();
  return {
    getToken: shared.getToken,
    fetchFn: shared.fetchFn,
    alert: shared.alert,
    ask: shared.ask!,
    dropFromQueue: shared.dropFromQueue!,
    openUrl: (url) => Linking.openURL(url),
    watchReturn: () => watchReturn(AppState),
    markSent: (id) => useDataStore.getState().markEmailSent(id),
  };
}
