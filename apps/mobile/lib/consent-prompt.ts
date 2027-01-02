/**
 * Before the agent texts or emails someone from the app: reads the consent on
 * file and, when it doesn't cover the message, says so and leaves the choice
 * with the agent (CASL). Used by a client's profile and Flight Control.
 */
import { Alert } from "react-native";
import { loadClientConsent } from "@agent-runway/core/lib/consent-writes";
import { contactConsent } from "@/lib/contact-consent";
import { signedInUserId } from "@/lib/signed-in-user";
import { supabase } from "@/lib/supabase";

type Say = (key: string, options?: Record<string, unknown>) => string;

export interface ConsentPrompt {
  client: { id: string; name: string; phone: string | null };
  type: "text" | "email";
  /** Opens Messages or Mail. */
  open: () => void;
  call: () => void;
  /** The clients wording, and the shared one. */
  t: Say;
  tCommon: Say;
}

let checking = false;

/** One check at a time: a second tap while it's reading does nothing. */
export async function withConsent({ client, type, open, call, t, tCommon }: ConsentPrompt): Promise<void> {
  if (checking) return;
  checking = true;
  const found = await contactConsent(type === "text" ? "sms" : "email", async () => {
    const userId = await signedInUserId();
    return userId ? loadClientConsent(supabase, userId, client.id) : null;
  }).finally(() => { checking = false; });
  if (found.kind === "ok") {
    open();
    return;
  }
  Alert.alert(
    found.kind === "warn" ? t(`contact.consent.${found.state}`, { name: client.name }) : t("contact.consent.notChecked"),
    found.kind === "warn" ? found.reason : t("contact.consent.notCheckedBody", { name: client.name }),
    [
      ...(client.phone ? [{ text: t("contact.consent.callInstead"), onPress: call }] : []),
      { text: t(type === "text" ? "contact.consent.textAnyway" : "contact.consent.emailAnyway"), onPress: open },
      { text: tCommon("nav.cancel"), style: "cancel" as const },
    ],
  );
}
