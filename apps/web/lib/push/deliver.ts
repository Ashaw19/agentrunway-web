/**
 * One notification to every phone a user has. Sent when any phone took it.
 * A phone Apple says is gone is switched off on the spot; when none are left
 * the caller falls back (the email assistant puts the alert on the Outlook
 * calendar instead).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { sendApns, type ApnsKey, type ApnsMessage, type ApnsPost } from "./apns";
import { disablePushDevice, movePushDevice, type PushDevice } from "./devices";

export type PushOutcome =
  /** At least one phone took it. */
  | "sent"
  /** No phone took it, but one may later (network, throttling, a key problem). */
  | "retry"
  /** Every phone is gone: send this another way. */
  | "noDevices";

export interface PushSender {
  admin: SupabaseClient;
  key: ApnsKey;
  now: () => Date;
  post?: ApnsPost;
}

const LOG = "[push]";

/**
 * Tries each device in `devices`; a device switched off here is removed from
 * the array, so a caller reusing it for the next message skips it.
 */
export async function sendPushToDevices(sender: PushSender, devices: PushDevice[], message: ApnsMessage): Promise<PushOutcome> {
  let sent = false;
  for (const device of [...devices]) {
    const result = await sendApns(sender.key, device, message, { post: sender.post, now: sender.now() });
    if (result.ok) {
      sent = true;
      if (result.environment !== device.environment) {
        device.environment = result.environment;
        await movePushDevice(sender.admin, device.id, result.environment).catch(() => {
          console.warn(LOG, "environment save failed", device.id);
        });
      }
      continue;
    }
    console.warn(LOG, "send failed", device.id, result.status ?? "no status", result.reason);
    if (result.deviceGone) {
      devices.splice(devices.indexOf(device), 1);
      await disablePushDevice(sender.admin, device.id, result.reason, sender.now()).catch(() => {
        console.warn(LOG, "disable failed", device.id);
      });
    }
  }
  if (sent) return "sent";
  return devices.length ? "retry" : "noDevices";
}
