/**
 * Before Text or Email on a client's profile opens another app: does the
 * consent on file cover it (CASL)? Core consentStatus decides, the same answer
 * the profile's Consent card shows. The message is the agent's own, so this
 * warns and leaves the choice with them. A check that can't finish says so.
 */
import { consentStatus, type ChannelConsent, type ConsentChannel } from "@agent-runway/core/engines/casl-consent-engine";
import { localConsentClock, localDayOf } from "@agent-runway/core/lib/consent-ledger";
import type { ClientConsentData } from "@agent-runway/core/lib/consent-writes";

export type ContactConsent =
  | { kind: "ok" }
  | { kind: "warn"; state: ChannelConsent["state"]; reason: string }
  | { kind: "unknown" };

/** Longest a tap on Text waits for the answer. */
export const CONSENT_WAIT_MS = 5_000;

export async function contactConsent(
  channel: ConsentChannel,
  load: () => Promise<ClientConsentData | null>,
  waitMs = CONSENT_WAIT_MS,
): Promise<ContactConsent> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const data = await Promise.race([
      load(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); }),
    ]);
    if (!data) return { kind: "unknown" };
    const on = consentStatus({ ...data.inputs, today: localConsentClock().today, dayOf: localDayOf })[channel];
    return on.canMessage ? { kind: "ok" } : { kind: "warn", state: on.state, reason: on.reason };
  } catch {
    return { kind: "unknown" };
  } finally {
    clearTimeout(timer);
  }
}
