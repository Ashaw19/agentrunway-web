/**
 * Drives the phone noticed, for Flight Crew and (through the bridge) Claude
 * and Duet:
 *
 *   getWaitingDrives  read: drives still waiting for business or personal
 *   answerDrive       write: business (logs the trip), personal or not my car
 *
 * The answer is always Andrew's: the model never decides that a drive was
 * business. Writes go through core drive-writers, the ones the phone uses.
 */

import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { APP_TIME_ZONE } from "@agent-runway/core/lib/local-date";
import { answerDrive, loadWaitingDrives, type DetectedDrive } from "@agent-runway/core/lib/drive-writers";
import { MILEAGE_TRIP_PURPOSES } from "@agent-runway/core/lib/vehicle-logbook-writes";
import { unsureWrite } from "@/lib/ai/tool-failure";

const when = new Intl.DateTimeFormat("en-CA", {
  timeZone: APP_TIME_ZONE, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

function driveLine(d: DetectedDrive): string {
  return `${when.format(new Date(d.started_at))} · ${d.km} km · ${d.from_place ?? "start not known"} to ${d.to_place ?? "end not known"} [drive id ${d.id}]`;
}

export function createDriveTools(supabase: SupabaseClient, userId: string): ToolSet {
  return {
    getWaitingDrives: tool({
      description:
        "Drives the agent's iPhone noticed that are still waiting for an answer: business, personal or not their car. Returns each drive's time, km, start and end place, and its id for answerDrive. Ask the agent which each one was; never guess from the places. A drive that ended at a showing confirmed by email is logged by the phone by itself and isn't listed here.",
      inputSchema: z.object({}),
      execute: async () => {
        try {
          const drives = await loadWaitingDrives(supabase, userId);
          return drives.length ? drives.map(driveLine).join("\n") : "No drives are waiting for an answer.";
        } catch {
          return "Couldn't load the waiting drives right now. Please try again.";
        }
      },
    }),

    answerDrive: tool({
      description:
        "Save the agent's answer for a waiting drive (getWaitingDrives gives the id). business logs it as a trip in the mileage log and needs what the trip was for, in the agent's words; personal and not_my_car stay out of the mileage log and remove the drive's places. Only with the answer the agent gave.",
      inputSchema: z.object({
        driveId: z.string().uuid().describe("From getWaitingDrives."),
        answer: z.enum(["business", "personal", "not_my_car"]),
        description: z.string().max(500).optional().describe("business: what the trip was for, as the agent said it."),
        purpose: z.string().max(100).optional().describe(`business: one of ${MILEAGE_TRIP_PURPOSES.join(", ")}, when one fits.`),
      }),
      needsApproval: true,
      execute: async (a) => {
        try {
          const out = await answerDrive(supabase, userId, a);
          // "Couldn't ..." is a thrown error or a dropped connection: it may have been saved.
          return out.ok || !out.message.startsWith("Couldn't") ? out.message : unsureWrite("save the answer for the drive");
        } catch {
          return unsureWrite("save the answer for the drive");
        }
      },
    }),
  };
}
