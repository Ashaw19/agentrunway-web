/** Showings read from Touchbase emails (booked-showings.ts). Made-up addresses, the emails' real layouts. */
import { describe, expect, it } from "vitest";
import { atlanticInstant, parseShowingEmail, showingRows } from "../mail/booked-showings";

const confirmation = (when = "Sunday, 2026-12-20, 1:00 PM - 1:30 PM", address = "MLS: NB123456, 12 Sample Drive Saint John") =>
  `Hello,\r\n\r\nYour showing is confirmed.\r\nAddress: ${address}\r\nDate/Time: ${when}\r\nLockbox: on the door\r\n`;
const THANKS = "Request for showing feedback\r\n\r\nThanks for showing 12 Sample Dr. on Sunday, 2026-12-20, 1:00 PM.\r\nHow did it go?";

describe("parseShowingEmail", () => {
  it("reads a confirmation: address, MLS number and Atlantic times", () => {
    expect(parseShowingEmail("Showing confirmation - 12 Sample Drive", confirmation())).toEqual({
      matchKey: "12 sample 2026-12-20T17:00:00.000Z",
      address: "12 Sample Drive Saint John",
      mlsNumber: "NB123456",
      startsAt: "2026-12-20T17:00:00.000Z",
      endsAt: "2026-12-20T17:30:00.000Z",
      cancelled: false,
    });
  });

  it("reads the lower-case time layout, and an address with no MLS number", () => {
    const s = parseShowingEmail("Showing confirmation", confirmation("Monday, 2026-07-06, 11:30am - 12:15pm", "8 Demo Road Rothesay"));
    expect(s).toMatchObject({ mlsNumber: null, address: "8 Demo Road Rothesay", startsAt: "2026-07-06T14:30:00.000Z", endsAt: "2026-07-06T15:15:00.000Z" });
  });

  it("the thanks email is the same showing as its confirmation", () => {
    const a = parseShowingEmail("Showing confirmation", confirmation());
    const b = parseShowingEmail("Request for showing feedback", THANKS);
    expect(b?.matchKey).toBe(a?.matchKey);
    expect(b?.endsAt).toBe("2026-12-20T17:30:00.000Z");
  });

  it("a request or message that isn't a confirmation names no showing", () => {
    expect(parseShowingEmail("Showing request - 12 Sample Drive", confirmation())).toBeNull();
    expect(parseShowingEmail("Feedback on property - MLS: NB123456", "Address: MLS: NB123456, 12 Sample Drive\nThanks")).toBeNull();
    expect(parseShowingEmail(null, null)).toBeNull();
  });

  it("a cancelled or declined subject marks the showing cancelled", () => {
    expect(parseShowingEmail("Showing cancelled - 12 Sample Drive", confirmation())?.cancelled).toBe(true);
    expect(parseShowingEmail("Showing declined", confirmation())?.cancelled).toBe(true);
  });

  it("an address with no civic number, or a time it can't read, is left out", () => {
    expect(parseShowingEmail("Showing confirmation", confirmation(undefined, "Lot on Sample Road"))).toBeNull();
    expect(parseShowingEmail("Showing confirmation", confirmation("Sunday, 2026-12-20, 13:00"))).toBeNull();
  });
});

describe("atlanticInstant", () => {
  it("handles noon, midnight and the clock-change days", () => {
    expect(atlanticInstant("2026-12-20", "12:00 PM")?.toISOString()).toBe("2026-12-20T16:00:00.000Z");
    expect(atlanticInstant("2026-12-20", "12:05 am")?.toISOString()).toBe("2026-12-20T04:05:00.000Z");
    // Clocks go ahead on March 14, 2027 and back on November 7, 2027.
    expect(atlanticInstant("2027-03-14", "1:00 PM")?.toISOString()).toBe("2027-03-14T16:00:00.000Z");
    expect(atlanticInstant("2027-11-07", "1:00 PM")?.toISOString()).toBe("2027-11-07T17:00:00.000Z");
    expect(atlanticInstant("2026-12-20", "25:00 PM")).toBeNull();
  });
});

describe("showingRows", () => {
  const mail = (id: string, subject: string, body: string, user = "u1") => ({ id, user_id: user, subject, body_text: body });

  it("keeps one row per showing, with the confirmation's fuller details", () => {
    const rows = showingRows([mail("m2", "Request for showing feedback", THANKS), mail("m1", "Showing confirmation", confirmation())]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ mls_number: "NB123456", address: "12 Sample Drive Saint John", mail_message_id: "m1", cancelled: false });
  });

  it("a later cancellation wins, and a later confirmation puts it back on", () => {
    const on = mail("m1", "Showing confirmation", confirmation());
    const off = mail("m2", "Showing cancelled", confirmation());
    expect(showingRows([on, off])[0].cancelled).toBe(true);
    expect(showingRows([on, off, mail("m3", "Showing confirmation", confirmation())])[0].cancelled).toBe(false);
  });

  it("keeps two people's showings apart", () => {
    expect(showingRows([mail("a", "Showing confirmation", confirmation()), mail("b", "Showing confirmation", confirmation(), "u2")])).toHaveLength(2);
  });
});
