/** Flight Crew's drive tools (lib/ai/drive-tools.ts). Made-up drives only. */
import { describe, expect, it } from "vitest";
import { undoTableBlocker, toolLabel } from "@agent-runway/core/lib/ai-activity";
import { UNSURE_WRITE_PHRASE } from "@agent-runway/core/lib/unsure-write";
import { NEEDS_APPROVAL_TOOLS, createPersonaAgentTools, describeApproval } from "../tools";
import { createDriveTools } from "../drive-tools";
import { fakeSupabase } from "./helpers/fake-supabase";

const USER = "user-1";
const ID = "00000000-0000-4000-8000-0000000000a1";
const rows = () => [{
  id: ID, user_id: USER, started_at: "2027-01-05T01:30:00Z", ended_at: "2027-01-05T01:52:00Z", km: 14.3,
  from_place: "1 Sample St", to_place: "12 Demo Dr", status: "waiting", booked_showing_id: null,
}];
type Execute = (input: Record<string, unknown>, opts: unknown) => Promise<string>;
const run = (client: Parameters<typeof createDriveTools>[0], name: string, input: Record<string, unknown> = {}) =>
  (createDriveTools(client, USER)[name].execute as Execute)(input, { toolCallId: "t", messages: [] });

describe("drive tools", () => {
  it("the answer waits behind the approval card, can be undone, and the Navigator has both", async () => {
    expect(NEEDS_APPROVAL_TOOLS.has("answerDrive")).toBe(true);
    expect(NEEDS_APPROVAL_TOOLS.has("getWaitingDrives")).toBe(false);
    expect(undoTableBlocker("detected_drives")).toBeNull();
    expect(toolLabel("answerDrive")).toBe("Answered a drive");
    const { client } = fakeSupabase({});
    const nav = createPersonaAgentTools(client, USER, "navigator");
    expect(nav).toHaveProperty("answerDrive");
    expect(nav).toHaveProperty("getWaitingDrives");
    expect(await describeApproval("answerDrive", { driveId: ID, answer: "business", description: "Sign drop-off" }, client, USER)).toContain("Sign drop-off");
  });

  it("lists waiting drives on Atlantic time with their ids", async () => {
    const out = await run(fakeSupabase({ detected_drives: rows() }).client, "getWaitingDrives");
    expect(out).toContain("14.3 km");
    expect(out).toContain("Jan");
    expect(out).toContain("9:30");
    expect(out).toContain(ID);
    expect(await run(fakeSupabase({ detected_drives: [] }).client, "getWaitingDrives")).toBe("No drives are waiting for an answer.");
  });

  it("business logs the trip; with no purpose it asks for one", async () => {
    const ok = fakeSupabase({ detected_drives: rows(), vehicles: [], mileage_logs: [] });
    expect(await run(ok.client, "answerDrive", { driveId: ID, answer: "business", description: "Sign drop-off" })).toContain("Trip logged");
    expect(ok.writes.map((w) => [w.table, w.op])).toEqual([["mileage_logs", "insert"], ["detected_drives", "update"]]);
    const none = fakeSupabase({ detected_drives: rows(), vehicles: [], mileage_logs: [] });
    expect(await run(none.client, "answerDrive", { driveId: ID, answer: "business" })).toContain("purpose");
    expect(none.writes).toEqual([]);
  });

  it("an unknown outcome says so", async () => {
    const { client } = fakeSupabase({}, { unreachable: ["detected_drives"] });
    expect(await run(client, "answerDrive", { driveId: ID, answer: "personal" })).toContain(UNSURE_WRITE_PHRASE);
  });
});
