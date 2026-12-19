/** "Ticked off." with an Undo: one wrong tap on a to-do can be put back where it was made. */
import i18n from "i18next";
import { useDataStore, type ContactTask } from "../stores/data-store";
import { useToastStore } from "../stores/toast-store";

export function offerUndoTick(task: ContactTask, onReopened?: () => void): void {
  useToastStore.getState().show(i18n.t("home:nextUp.ticked"), "success", undefined, {
    label: i18n.t("home:nextUpToast.undo"),
    onPress: async () => {
      if (await useDataStore.getState().reopenTask(task)) onReopened?.();
    },
  });
}
