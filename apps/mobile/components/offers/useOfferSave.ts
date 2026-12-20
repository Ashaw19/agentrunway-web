/**
 * The save button's state for the offer forms: one save at a time (a second
 * tap while saving does nothing), and on failure the reason stays on the form
 * with everything typed kept.
 */
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { OfferWriteOutcome } from "@agent-runway/core/lib/offer-writers";
import type { WriteOutcome } from "@agent-runway/core/lib/record-writers";
import { runOfferSave } from "@/lib/offer-save";

export function useOfferSave(offlineText: string) {
  const { t } = useTranslation("clients");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  const run = useCallback(
    async <T extends OfferWriteOutcome | WriteOutcome>(write: (userId: string) => Promise<T>): Promise<OfferWriteOutcome | null> => {
      if (busy.current) return null;
      busy.current = true;
      setSaving(true);
      setError(null);
      try {
        const res = await runOfferSave(write);
        if (res.status === "saved") return res.outcome;
        setError(res.status === "offline" ? offlineText : res.status === "signed_out" ? t("offers.signedOut") : res.message);
        return null;
      } finally {
        busy.current = false;
        setSaving(false);
      }
    },
    [offlineText, t],
  );

  return { saving, error, run };
}
