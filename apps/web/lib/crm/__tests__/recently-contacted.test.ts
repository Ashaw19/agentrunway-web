import { describe, it, expect } from "vitest";
import { recentlyContactedClientIds, IDLE_MONTHS, clientsWithOpenFollowUp, lastInTouch, monthsSinceLabel } from "../recently-contacted";

/**
 * Flight Control's 14-day suppression.
 *
 * "Mark as sent" writes outreach_queue.sent_at but logs no CRM activity, so
 * clients.last_contact_at never moves. Before this helper the scan only read
 * last_contact_at — a client you had just emailed from Flight Control came
 * straight back as the top card, and nobody else could rotate in.
 */

const NOW = new Date(2026, 9, 6, 12); // 2026-10-06 local noon
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

describe("recentlyContactedClientIds", () => {
  it("suppresses a client whose CRM last contact is within 14 days", () => {
    const ids = recentlyContactedClientIds(
      [{ id: "a", last_contact_at: daysAgo(3) }],
      [],
      NOW,
    );
    expect(ids.has("a")).toBe(true);
  });

  it("does not suppress a CRM last contact older than 14 days", () => {
    const ids = recentlyContactedClientIds(
      [{ id: "a", last_contact_at: daysAgo(15) }],
      [],
      NOW,
    );
    expect(ids.has("a")).toBe(false);
  });

  it("suppresses a client emailed from Flight Control within 14 days", () => {
    const ids = recentlyContactedClientIds(
      [{ id: "a", last_contact_at: null }],
      [{ client_id: "a", sent_at: daysAgo(2) }],
      NOW,
    );
    expect(ids.has("a")).toBe(true);
  });

  it("ignores Flight Control sends older than 14 days and malformed rows", () => {
    const ids = recentlyContactedClientIds(
      [],
      [
        { client_id: "a", sent_at: daysAgo(20) },
        { client_id: "b", sent_at: null },
        { client_id: null, sent_at: daysAgo(1) },
      ],
      NOW,
    );
    expect(ids.size).toBe(0);
  });
});

describe("idle past clients: months since last in touch, not since the last deal", () => {
  const NOW = new Date("2026-12-13T17:00:00Z");

  it("a past client contacted after their deal is measured from the contact (Nancy Doyle, 12-13)", () => {
    // Deal June 2024, texted Nov 15 2026: not 29 months idle, 0 months.
    const touch = lastInTouch("2024-06-30", "2026-11-15T12:00:00Z");
    expect(touch.toISOString().slice(0, 10)).toBe("2026-11-15");
    expect(touch > new Date(NOW.getTime() - IDLE_MONTHS * 30 * 864e5)).toBe(true);
    expect(monthsSinceLabel(touch, NOW)).toBe("0 months");
  });

  it("with no contact recorded, the deal date counts", () => {
    const touch = lastInTouch("2024-06-30", null);
    expect(touch.toISOString().slice(0, 10)).toBe("2024-06-30");
    expect(monthsSinceLabel(touch, NOW)).toBe("29 months");
  });

  it("a contact older than the deal doesn't move it back", () => {
    expect(lastInTouch("2025-03-01", "2024-01-10T00:00:00Z").toISOString().slice(0, 10)).toBe("2025-03-01");
  });

  it("one month reads singular; a bad contact date is ignored", () => {
    expect(monthsSinceLabel(new Date("2026-11-10T12:00:00Z"), NOW)).toBe("1 month");
    expect(lastInTouch("2024-06-30", "not a date").toISOString().slice(0, 10)).toBe("2024-06-30");
  });

  it("a client with an open Checklist item has a follow-up planned; ticked-off items don't count", () => {
    const ids = clientsWithOpenFollowUp([
      { client_id: "nancy", completed_at: null },
      { client_id: "pat", completed_at: "2026-10-28T12:00:00Z" },
      { client_id: null, completed_at: null },
    ]);
    expect([...ids]).toEqual(["nancy"]);
  });
});
