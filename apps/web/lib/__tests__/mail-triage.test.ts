import { describe, it, expect } from "vitest";
import { skipReason, matchCandidates, isKnownSender, isSystemAddress } from "../mail/triage";

const own = ["andrew@example.test"];
const base = { folder: "inbox" as const, from_address: "x@example.test", subject: "Hi", body_text: "Hello" };

const directory = {
  clients: [
    { id: "c1", name: "Sam Example", email: "Sam@Example.test" },
    { id: "c2", name: "No Email", email: null },
  ],
  workContacts: [{ id: "w1", name: "Lawyer Example", email: "law@example.test", role: "lawyer" }],
  deals: [
    { ref: { pipelineDealId: "p1" }, address: "10 Example Court", clientName: "Sam Example" },
    { ref: { transactionId: "t1" }, address: "Lot Unnumbered Road", clientName: null },
  ],
};

describe("skipReason", () => {
  it("does not skip e-signature senders", () => {
    expect(skipReason({ ...base, from_address: "secure@authentisign.com", subject: "Signing complete" }, own)).toBeNull();
    expect(skipReason({ ...base, from_address: "noreply@docusign.net" }, own)).toBeNull();
  });
  it("skips no-reply senders", () => {
    expect(skipReason({ ...base, from_address: "noreply@realtor.ca" }, own)).toBe("no_reply_sender");
    expect(skipReason({ ...base, from_address: "Do-Not-Reply@example.test" }, own)).toBe("no_reply_sender");
  });
  it("skips self messages but not replies or forwards", () => {
    const m = { ...base, from_address: "andrew@example.test" };
    expect(skipReason(m, own)).toBe("self");
    expect(skipReason({ ...m, subject: "RE: Offer" }, own)).toBeNull();
    expect(skipReason({ ...m, subject: "fwd: Offer" }, own)).toBeNull();
    expect(skipReason({ ...m, subject: "FW: Offer" }, own)).toBeNull();
    expect(skipReason({ ...m, folder: "sent" }, own)).toBeNull();
  });
  it("skips newsletters only from unknown senders", () => {
    const m = { ...base, body_text: "Click to Unsubscribe" };
    expect(skipReason(m, own)).toBe("newsletter");
    expect(skipReason(m, own, false)).toBe("newsletter");
    expect(skipReason(m, own, true)).toBeNull();
  });
  it("never skips sent mail as a newsletter, even quoting an unsubscribe footer", () => {
    const m = { ...base, folder: "sent" as const, from_address: "andrew@example.test", body_text: "Thanks!\n> Unsubscribe" };
    expect(skipReason(m, own)).toBeNull();
  });
  it("never treats e-signature senders as newsletters", () => {
    const m = { ...base, from_address: "secure@authentisign.com", body_text: "Signed. Unsubscribe here" };
    expect(skipReason(m, own)).toBeNull();
  });
  it("only exempts exact e-signature domains", () => {
    expect(skipReason({ ...base, from_address: "noreply@authentisign.com.evil.test" }, own)).toBe("no_reply_sender");
    expect(skipReason({ ...base, from_address: "noreply@notauthentisign.com" }, own)).toBe("no_reply_sender");
  });
  it("never skips inbox mail from a lead-notice sender as a newsletter or no-reply sender", () => {
    const body = "You've received a new lead named Sam Sample. Unsubscribe from these emails";
    for (const from of ["leads@followupboss.com", "Leads@EllisRealty.ca", "realtor-site@agentrunway.ca"]) {
      expect(skipReason({ ...base, from_address: from, body_text: body }, own)).toBeNull();
      expect(skipReason({ ...base, from_address: from, body_text: body }, own, false)).toBeNull();
    }
    // Anyone else with the same footer is still a newsletter.
    expect(skipReason({ ...base, from_address: "news@portal.example.test", body_text: body }, own)).toBe("newsletter");
  });
  it("never skips inbox mail from a notice-only sender (Touchbase), and its address is a system address", () => {
    const body = "Notice on property. To stop these emails, unsubscribe.";
    for (const from of ["touchbase@telmatik.com", "TouchBase@Telmatik.com"]) {
      expect(skipReason({ ...base, from_address: from, subject: "Notice on property - MLS: NB000001", body_text: body }, own)).toBeNull();
      expect(isSystemAddress(from)).toBe(true);
    }
    expect(isSystemAddress("agent@telmatik.com")).toBe(false);
  });
  it("skips own alerts first", () => {
    expect(skipReason({ ...base, subject: "Agent Runway test alert" }, own)).toBe("own_alert");
    expect(skipReason({ ...base, from_address: "andrew@example.test", body_text: "Open in Agent Runway" }, own)).toBe("own_alert");
  });
});

describe("isKnownSender", () => {
  it("matches client and work contact emails case-insensitively", () => {
    expect(isKnownSender("sam@example.TEST", directory)).toBe(true);
    expect(isKnownSender("law@example.test", directory)).toBe(true);
    expect(isKnownSender("other@example.test", directory)).toBe(false);
    expect(isKnownSender(null, directory)).toBe(false);
  });
});

describe("matchCandidates", () => {
  it("matches deal by number and street word, client by cc, dedupes", () => {
    const r = matchCandidates(
      {
        from_address: "other@example.test",
        to_addresses: ["x@example.test"],
        cc_addresses: ["SAM@example.test", "sam@example.test"],
        subject: "Re: 10 Example",
        body_text: "About 10 example court again",
      },
      directory,
    );
    expect(r.clients).toEqual(["c1"]);
    expect(r.workContacts).toEqual([]);
    expect(r.deals).toEqual([{ pipelineDealId: "p1" }]);
  });
  it("treats address punctuation literally", () => {
    const d = { ...directory, deals: [{ ref: { pipelineDealId: "p9" }, address: "10 Ex.ample Court", clientName: null }] };
    const input = { from_address: null, to_addresses: [], cc_addresses: [], subject: "Re: 10 Exxample", body_text: "" };
    expect(matchCandidates(input, d).deals).toEqual([]);
  });
  it("collapses deals with the same ref", () => {
    const d = { ...directory, deals: [
      { ref: { pipelineDealId: "p1" }, address: "10 Example Court", clientName: null },
      { ref: { pipelineDealId: "p1" }, address: "10 Example Crt", clientName: null },
    ] };
    const input = { from_address: null, to_addresses: [], cc_addresses: [], subject: "10 Example", body_text: "" };
    expect(matchCandidates(input, d).deals).toEqual([{ pipelineDealId: "p1" }]);
  });
  it("does not match partial numbers or unnumbered addresses", () => {
    const r = matchCandidates(
      { from_address: "law@example.test", to_addresses: [], cc_addresses: [], subject: "110 Example", body_text: "Lot Unnumbered" },
      directory,
    );
    expect(r.deals).toEqual([]);
    expect(r.workContacts).toEqual(["w1"]);
  });
});

describe("isSystemAddress", () => {
  it("is true for no-reply locals and signature domains", () => {
    expect(isSystemAddress("do-not-reply@transactiondesk.com")).toBe(true);
    expect(isSystemAddress("noreply@example.test")).toBe(true);
    expect(isSystemAddress("anyone@mail.docusign.net")).toBe(true);
  });
  it("is false for people, lookalike domains and null", () => {
    expect(isSystemAddress("kim@example.test")).toBe(false);
    expect(isSystemAddress("kim@nottransactiondesk.com")).toBe(false);
    expect(isSystemAddress(null)).toBe(false);
  });
});
