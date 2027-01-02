/**
 * While signed in: sends the phone's drives on when the app opens and when
 * the recorder has something new, and gives the recorder its notification
 * words in the app's language.
 */
import { useEffect } from "react";
import { AppState } from "react-native";
import tracker from "@/modules/drive-tracker";
import { syncDrives, useDrivesStore } from "@/stores/drives-store";
import { useT } from "@/lib/useT";

export function useDriveSync() {
  const { t, locale } = useT("profile");

  useEffect(() => {
    if (!tracker) return;
    void syncDrives();
    const change = tracker.addListener("onChange", () => void syncDrives());
    const state = AppState.addEventListener("change", (s) => {
      if (s === "active") void syncDrives();
      // An answer still inside its Undo is kept when the app goes away.
      else void useDrivesStore.getState().commit();
    });
    return () => {
      change.remove();
      state.remove();
    };
  }, []);

  useEffect(() => {
    void tracker
      ?.setWords({
        askTitle: t("drives.notice.askTitle"),
        askBody: t("drives.notice.askBody"),
        askBodyShort: t("drives.notice.askBodyShort"),
        showingTitle: t("drives.notice.showingTitle"),
        showingBody: t("drives.notice.showingBody"),
        "Client showing": t("drives.purposes.Client showing"),
        "Listing appointment": t("drives.purposes.Listing appointment"),
        "Client meeting": t("drives.purposes.Client meeting"),
        business: t("drives.notice.other"),
        businessPrompt: t("drives.whatFor"),
        save: t("drives.save"),
        personal: t("drives.personal"),
        notMyCar: t("drives.notMyCar"),
        notShowing: t("drives.notShowing"),
      })
      .catch(() => undefined);
    // `t` changes with the language.
  }, [t, locale]);
}
