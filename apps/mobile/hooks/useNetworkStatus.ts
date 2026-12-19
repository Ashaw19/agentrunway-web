/**
 * Sends what was saved on the phone with no connection (stores/offline-queue).
 *
 * React Native has no online/offline events and no navigator.onLine, so this
 * used to do nothing on a phone and queued saves were never sent (found
 * 2026-12-18). It now tries at launch, each time the app comes to the front,
 * and every 30 seconds while something waits and the app is open. A try with
 * no connection costs nothing and loses nothing. The web export also listens
 * to the browser's own events.
 */

import { useEffect } from "react";
import { AppState, Platform } from "react-native";
import { useDataStore } from "../stores/data-store";
import { useOfflineQueueStore } from "../stores/offline-queue";

const RETRY_EVERY_MS = 30_000;

async function sendWaiting(): Promise<void> {
  const queue = useOfflineQueueStore.getState();
  if (queue.queue.length === 0) return;
  const receipts = queue.queue.some((m) => m.type === "addReceipt");
  const saved = await queue.processQueue();
  if (saved === 0) return;
  // What the screens show, with the rows as the database saved them.
  const store = useDataStore.getState();
  useDataStore.setState({ _clientActivitiesFetchedAt: {} });
  await Promise.all([store.fetchAll(), receipts ? store.fetchReceipts() : undefined]);
}

const attempt = () => {
  sendWaiting().catch((err) => console.warn("sending queued saves failed:", err));
};

export function useNetworkStatus() {
  useEffect(() => {
    attempt();
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") attempt();
    });
    const timer = setInterval(() => {
      if (AppState.currentState === "active") attempt();
    }, RETRY_EVERY_MS);

    if (Platform.OS !== "web" || typeof window === "undefined") {
      return () => {
        appState.remove();
        clearInterval(timer);
      };
    }

    const { setOnline } = useOfflineQueueStore.getState();
    setOnline(navigator.onLine);
    const online = () => {
      setOnline(true);
      attempt();
    };
    const offline = () => setOnline(false);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    return () => {
      appState.remove();
      clearInterval(timer);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
    };
  }, []);
}
