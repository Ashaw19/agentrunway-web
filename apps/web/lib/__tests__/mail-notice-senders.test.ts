/** Notice-only senders (Touchbase). Made-up data only. */
import { describe, expect, it } from "vitest";
import { NOTICE_ONLY_SENDERS, isNoticeOnlySender, noticeSenderLabel } from "../mail/notice-senders";
import { noticeAlertTitle } from "../mail/reply-rules";

describe("notice-only senders", () => {
  it("knows Touchbase, ignoring case and spaces", () => {
    expect([...NOTICE_ONLY_SENDERS.keys()]).toEqual(["touchbase@telmatik.com"]);
    expect(isNoticeOnlySender("touchbase@telmatik.com")).toBe(true);
    expect(isNoticeOnlySender(" TouchBase@Telmatik.com ")).toBe(true);
    expect(noticeSenderLabel("TOUCHBASE@telmatik.com")).toBe("Touchbase");
  });
  it("is false for anyone else or nothing", () => {
    for (const a of ["agent@telmatik.com", "touchbase@telmatik.com.example.test", "", null, undefined]) {
      expect(isNoticeOnlySender(a)).toBe(false);
      expect(noticeSenderLabel(a)).toBeNull();
    }
  });
});

describe("noticeAlertTitle", () => {
  it("prefixes the subject, collapses spaces and drops a trailing ...", () => {
    expect(noticeAlertTitle("Touchbase", "  Showing confirmation -  Jo Agent,   Sample Realty...")).toBe(
      "Touchbase: Showing confirmation - Jo Agent, Sample Realty",
    );
    expect(noticeAlertTitle("Touchbase", "Notice on property - MLS: NB000001, 10 Example Court Saint John…")).toBe(
      "Touchbase: Notice on property - MLS: NB000001, 10 Example Court Saint John",
    );
  });
  it("cuts a long subject at a word to about 70 characters", () => {
    const long = "Pre-approved - Showing confirmation - Jo Agent, Sample Realty Brokerage Inc, 10 Example Court Saint John NB";
    const t = noticeAlertTitle("Touchbase", long);
    expect(t.length).toBeLessThanOrEqual("Touchbase: ".length + 70);
    expect(t).toBe("Touchbase: Pre-approved - Showing confirmation - Jo Agent, Sample Realty");
  });
  it("says new notice with no subject", () => {
    expect(noticeAlertTitle("Touchbase", "   ")).toBe("Touchbase: new notice");
    expect(noticeAlertTitle("Touchbase", null)).toBe("Touchbase: new notice");
  });
});
