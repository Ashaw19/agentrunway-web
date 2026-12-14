import { describe, it, expect } from "vitest";
import { planApply, vendorKey, type ApplyContext, type DealSnapshot } from "../mail/apply-plan";
import type { MailUnderstanding } from "../mail/understanding";

const PIPE: DealSnapshot = { kind: "pipeline", id: "d1", expectedCloseDate: "2026-03-15", estimatedPrice: 400000 };

function u(over: Partial<MailUnderstanding> = {}): MailUnderstanding {
  return {
    senderRole: "lawyer",
    contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null },
    deal: { ref: { pipelineDealId: "d1" }, evidence: "" },
    facts: [],
    personalDetails: [],
    documents: [],
    signingNotice: null,
    receipt: null,
    lead: null,
    replyOwed: false,
    draftReply: null,
    confidence: { contact: "high", deal: "high" },
    ...over,
  };
}
function ctx(over: Partial<ApplyContext> = {}, uo: Partial<MailUnderstanding> = {}): ApplyContext {
  return {
    folder: "inbox",
    subject: "Re: 10 Example Court",
    fromName: "Brett Sample",
    fromAddress: "brett@example.test",
    senderWorkRole: null,
    understanding: u(uo),
    deal: PIPE,
    vendorRule: null,
    openConditions: [],
    leadSource: false,
    matchedClientEmail: null,
    receivedDay: "2026-03-10",
    ...over,
  };
}
const closing = (value: string, statesChange = true) => ({
  kind: "closing_date" as const,
  value,
  quote: `closing is now ${value}`,
  statesChange,
});
const receipt = (over = {}) => ({
  vendor: "Staples",
  total: "$10.00",
  hst: "$1.30",
  businessOrPersonal: "business" as const,
  quote: "total $10.00 hst $1.30",
  receiptDate: "2026-03-01",
  categoryKey: "office",
  ...over,
});

describe("planApply", () => {
  it("personal mail writes nothing", () => {
    const p = planApply(
      ctx({}, {
        senderRole: "personal",
        documents: [{ attachmentName: "a.pdf", docType: "aps" }],
        facts: [closing("2026-03-20")],
        contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null },
      }),
    );
    expect(p).toEqual({
      skipAll: true, client: null, timeline: null, notes: [], followUps: [], closingDate: null,
      flags: [], fileDocuments: false, linkPeople: false, receipt: null,
    });
  });

  it("sent mail never changes or flags a closing date or price", () => {
    const p = planApply(ctx({ folder: "sent" }, { facts: [closing("2026-03-20"), { kind: "price", value: "$1", quote: "price is $1", statesChange: false }] }));
    expect(p.closingDate).toBeNull();
    expect(p.flags).toEqual([]);
  });

  it("lawyer inbox stating a change applies it", () => {
    const p = planApply(ctx({ senderWorkRole: "lawyer" }, { facts: [closing("2026-03-20")] }));
    expect(p.closingDate).toEqual({ action: "apply", date: "2026-03-20", quote: "closing is now 2026-03-20" });
    expect(p.flags).toEqual([]);
  });

  it("client sender with a differing date raises a discrepancy flag", () => {
    const p = planApply(ctx({}, { senderRole: "client", facts: [closing("2026-03-20")] }));
    expect(p.closingDate).toBeNull();
    expect(p.flags).toHaveLength(1);
    expect(p.flags[0]).toMatchObject({
      kind: "discrepancy",
      title: "Closing date differs: Agent Runway has 15 Mar 2026, the email says 20 Mar 2026",
    });
  });

  it("lawyer repeating a date without statesChange is flagged, not applied", () => {
    const p = planApply(ctx({}, { facts: [closing("2026-03-20", false)] }));
    expect(p.closingDate).toBeNull();
    expect(p.flags.map((f) => f.kind)).toEqual(["discrepancy"]);
  });

  it("same day does nothing", () => {
    const p = planApply(ctx({}, { facts: [closing("2026-03-15")] }));
    expect(p.closingDate).toBeNull();
    expect(p.flags).toEqual([]);
  });

  it("empty AR date is filled by any non-personal sender", () => {
    const deal: DealSnapshot = { kind: "pipeline", id: "d1", expectedCloseDate: null, estimatedPrice: null };
    const p = planApply(ctx({ deal }, { senderRole: "client", facts: [closing("2026-03-20", false)] }));
    expect(p.closingDate).toEqual({ action: "fill", date: "2026-03-20", quote: "closing is now 2026-03-20" });
  });

  it("price differences are flagged for lawyers and never written", () => {
    const p = planApply(ctx({}, { facts: [{ kind: "price", value: "$410,000", quote: "price is $410,000", statesChange: false }] }));
    expect(p.closingDate).toBeNull();
    expect(p.flags[0]).toMatchObject({ kind: "discrepancy" });
    expect(p.flags[0]!.title).toContain("Price differs");
  });

  it("low deal confidence: no closing date, unsure_match flag", () => {
    const p = planApply(ctx({}, { facts: [closing("2026-03-20")], confidence: { contact: "high", deal: "low" } }));
    expect(p.closingDate).toBeNull();
    expect(p.flags).toEqual([
      { kind: "unsure_match", title: "Check this match: Re: 10 Example Court", details: { reason: "low confidence", contact: "high", deal: "low" } },
    ]);
  });

  it("low contact confidence: timeline only, no notes, follow-ups or create", () => {
    const p = planApply(ctx({}, {
      senderRole: "new_lead",
      contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null },
      personalDetails: [{ detail: "tournament this weekend", followUpOn: "2026-03-02", quote: "tournament this weekend" }],
      confidence: { contact: "low", deal: "high" },
    }));
    expect(p.timeline).not.toBeNull();
    expect(p.notes).toEqual([]);
    expect(p.followUps).toEqual([]);
    expect(p.flags.map((f) => f.kind)).toEqual(["unsure_match"]);
    const q = planApply(ctx({}, {
      senderRole: "new_lead",
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: { name: "Pat Made", email: null, phone: null, company: null } },
      confidence: { contact: "low", deal: "high" },
    }));
    expect(q.client).toBeNull();
  });

  it("new_lead newPerson on inbox creates a client; co_op_agent does not", () => {
    const np = { name: "Pat Made", email: "pat@example.com", phone: null, company: null };
    const a = planApply(ctx({ fromAddress: "pat@example.com" }, { senderRole: "new_lead", contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: np } }));
    expect(a.client).toEqual({ kind: "create", name: "Pat Made", email: "pat@example.com", phone: null });
    expect(a.timeline!.line).toBe("Email from Pat: Re: 10 Example Court");
    const b = planApply(ctx({}, { senderRole: "co_op_agent", contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: np } }));
    expect(b.client).toBeNull();
    expect(b.timeline).toBeNull();
  });

  it("personal detail with a date becomes a note and follow-up", () => {
    const p = planApply(ctx({}, {
      senderRole: "client",
      contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null },
      personalDetails: [{ detail: "tournament this weekend", followUpOn: "2026-03-02", quote: "tournament this weekend" }],
    }));
    expect(p.client).toEqual({ kind: "existing", id: "c1" });
    expect(p.notes).toEqual([{ text: "tournament this weekend" }]);
    expect(p.followUps).toEqual([{ title: "Follow up with Brett: tournament this weekend", dueDate: "2026-03-02" }]);
  });

  it("sent timeline says Email to and no-name wording is address free", () => {
    const p = planApply(ctx({ folder: "sent", subject: null, fromName: "Andrew Shaw" }, {
      senderRole: "client", contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null },
      personalDetails: [{ detail: "likes golf", followUpOn: "2026-03-02", quote: "likes golf" }],
    }));
    expect(p.timeline!.line).toBe("Email sent: no subject");
    // Notes and follow-ups come from inbox mail only.
    expect(p.notes).toEqual([]);
    expect(p.followUps).toEqual([]);
  });

  it("waived fact flags only with an open condition", () => {
    const facts = [{ kind: "condition_waived" as const, value: "financing waived", quote: "financing is waived", statesChange: false }];
    const withOpen = planApply(ctx({ openConditions: [{ kind: "financing", label: "Financing" }] }, { facts }));
    expect(withOpen.flags).toHaveLength(1);
    expect(withOpen.flags[0]).toMatchObject({ kind: "condition_email", title: "Email says financing waived. No signed Waiver on file yet." });
    expect(planApply(ctx({}, { facts })).flags).toEqual([]);
  });

  it("fileDocuments and linkPeople", () => {
    const docs = [{ attachmentName: "a.pdf", docType: "aps" }];
    const a = planApply(ctx({}, { documents: docs }));
    expect(a.fileDocuments).toBe(true);
    expect(a.linkPeople).toBe(true);
    const b = planApply(ctx({}, { documents: docs, contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null } }));
    expect(b.linkPeople).toBe(false);
    const c = planApply(ctx({}, { deal: { ref: null, evidence: "" }, documents: docs }));
    expect(c.fileDocuments).toBe(false);
    expect(c.linkPeople).toBe(false);
  });

  it("receipt decisions", () => {
    const bill = { senderRole: "receipt_or_bill" as const, deal: { ref: null, evidence: "" } };
    expect(planApply(ctx({ vendorRule: "personal" }, { ...bill, receipt: receipt() })).receipt).toEqual({ decision: "personal", decidedBy: "vendor_rule" });
    expect(planApply(ctx({}, { ...bill, receipt: receipt() })).receipt).toEqual({ decision: "business", decidedBy: "assistant" });
    expect(planApply(ctx({}, { ...bill, receipt: receipt({ categoryKey: null }) })).receipt!.decision).toBe("ask");
    expect(planApply(ctx({}, { ...bill, receipt: receipt({ businessOrPersonal: "unsure" }) })).receipt!.decision).toBe("ask");
  });

  it("strings carry no dashes", () => {
    const p = planApply(ctx({}, { senderRole: "client", facts: [closing("2026-03-20")], contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null } }));
    expect(JSON.stringify(p)).not.toMatch(/[–—]/);
  });
});

describe("review fixes", () => {
  it("linking a guessed sender as a work contact raises one unsure_match", () => {
    const guess = { matchedClientId: null, matchedWorkContactId: null, newPerson: { name: "Lee Lawyer", email: null, phone: null, company: null } };
    const p = planApply(ctx({}, { contact: guess, confidence: { contact: "low", deal: "high" } }));
    expect(p.linkPeople).toBe(true);
    expect(p.flags).toEqual([
      { kind: "unsure_match", title: "Check this match: Re: 10 Example Court", details: { reason: "low confidence", contact: "low", deal: "high" } },
    ]);
    const both = planApply(ctx({}, { contact: guess, confidence: { contact: "low", deal: "low" } }));
    expect(both.flags.filter((f) => f.kind === "unsure_match")).toHaveLength(1);
    expect(planApply(ctx({}, { contact: guess })).flags).toEqual([]);
  });
  it("low deal confidence suppresses price and date discrepancy flags", () => {
    const p = planApply(ctx({}, {
      confidence: { contact: "high", deal: "low" },
      facts: [{ kind: "price", value: "$410,000", quote: "price is $410,000", statesChange: false }, closing("2026-03-20", false)],
    }));
    expect(p.flags.map((f) => f.kind)).toEqual(["unsure_match"]);
  });
  it("low deal confidence blocks fill", () => {
    const deal: DealSnapshot = { kind: "pipeline", id: "d1", expectedCloseDate: null, estimatedPrice: null };
    expect(planApply(ctx({ deal }, { confidence: { contact: "high", deal: "low" }, facts: [closing("2026-03-20")] })).closingDate).toBeNull();
  });
  it("applies on a transaction snapshot", () => {
    const deal: DealSnapshot = { kind: "transaction", id: "t1", date: "2026-03-15", salePrice: 400000 };
    const p = planApply(ctx({ deal, senderWorkRole: "lawyer" }, { deal: { ref: { transactionId: "t1" }, evidence: "" }, facts: [closing("2026-03-20")] }));
    expect(p.closingDate).toEqual({ action: "apply", date: "2026-03-20", quote: "closing is now 2026-03-20" });
  });
  it("linkPeople is false when a client is created", () => {
    const np = { name: "Pat Made", email: null, phone: null, company: null };
    const p = planApply(ctx({}, { senderRole: "new_lead", contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: np } }));
    expect(p.client?.kind).toBe("create");
    expect(p.linkPeople).toBe(false);
  });
  it("condition titles: Fulfillment wording and no doubled full stop", () => {
    const open = [{ kind: "financing", label: "Financing" }];
    const a = planApply(ctx({ openConditions: open }, { facts: [{ kind: "condition_fulfilled", value: "inspection is fulfilled.", quote: "inspection is fulfilled.", statesChange: false }] }));
    expect(a.flags[0]!.title).toBe("Email says inspection is fulfilled. No signed Fulfillment on file yet.");
    const b = planApply(ctx({ openConditions: open }, { facts: [{ kind: "condition_waived", value: "financing is waived.", quote: "financing is waived.", statesChange: false }] }));
    expect(b.flags[0]!.title).toBe("Email says financing is waived. No signed Waiver on file yet.");
  });
});

describe("final review fixes", () => {
  const bill = { senderRole: "receipt_or_bill" as const, deal: { ref: null, evidence: "" } };
  const ask = { decision: "ask", decidedBy: "assistant" };

  it("I: only an inbox bill with no deal from a receipt_or_bill sender becomes an automatic business expense", () => {
    expect(planApply(ctx({}, { ...bill, receipt: receipt() })).receipt).toEqual({ decision: "business", decidedBy: "assistant" });
    expect(planApply(ctx({ vendorRule: "business" }, { ...bill, receipt: receipt() })).receipt).toEqual({ decision: "business", decidedBy: "vendor_rule" });
  });
  it("I: a receipt in sent mail asks", () => {
    expect(planApply(ctx({ folder: "sent" }, { ...bill, receipt: receipt() })).receipt).toEqual(ask);
    expect(planApply(ctx({ folder: "sent", vendorRule: "business" }, { ...bill, receipt: receipt() })).receipt).toEqual(ask);
  });
  it("I: a deal-linked deposit receipt asks", () => {
    const deposit = receipt({ vendor: "Example Realty Trust", quote: "deposit received $10.00", hst: null });
    expect(planApply(ctx({}, { senderRole: "receipt_or_bill", receipt: deposit })).receipt).toEqual(ask);
    expect(planApply(ctx({}, { senderRole: "brokerage_admin", receipt: deposit })).receipt).toEqual(ask);
  });
  it("I: a lawyer's statement asks, even with a business vendor rule", () => {
    const lawyer = { senderRole: "lawyer" as const, deal: { ref: null, evidence: "" } };
    expect(planApply(ctx({}, { ...lawyer, receipt: receipt() })).receipt).toEqual(ask);
    expect(planApply(ctx({ vendorRule: "business" }, { ...lawyer, receipt: receipt() })).receipt).toEqual(ask);
    expect(planApply(ctx({}, { senderRole: "inspector", deal: { ref: null, evidence: "" }, receipt: receipt() })).receipt).toEqual(ask);
  });
  it("I: personal stays personal whoever sent it", () => {
    expect(planApply(ctx({ folder: "sent" }, { receipt: receipt({ businessOrPersonal: "personal" }) })).receipt).toEqual({ decision: "personal", decidedBy: "assistant" });
    expect(planApply(ctx({ vendorRule: "personal" }, { receipt: receipt() })).receipt).toEqual({ decision: "personal", decidedBy: "vendor_rule" });
  });

  it("L: a lawyer-role reading from an address with no stored work contact is a discrepancy flag", () => {
    const p = planApply(ctx({ senderWorkRole: null }, { facts: [closing("2026-03-20")] }));
    expect(p.closingDate).toBeNull();
    expect(p.flags.map((f) => f.kind)).toEqual(["discrepancy"]);
  });
  it("L: a stored lawyer, lender, broker, brokerage admin, coordinator or other agent may apply", () => {
    for (const role of ["lawyer", "lender", "mortgage_broker", "brokerage_admin", "transaction_coordinator", "co_op_agent"]) {
      const p = planApply(ctx({ senderWorkRole: role }, { facts: [closing("2026-03-20")] }));
      expect(p.closingDate).toEqual({ action: "apply", date: "2026-03-20", quote: "closing is now 2026-03-20" });
    }
  });
  it("L: a stored inspector, appraiser, contractor or other may not", () => {
    for (const role of ["inspector", "appraiser", "contractor", "other"]) {
      const p = planApply(ctx({ senderWorkRole: role }, { facts: [closing("2026-03-20")] }));
      expect(p.closingDate).toBeNull();
      expect(p.flags.map((f) => f.kind)).toEqual(["discrepancy"]);
    }
  });
  it("L: a stored lawyer still needs the model's sender role and a stated change", () => {
    expect(planApply(ctx({ senderWorkRole: "lawyer" }, { senderRole: "client", facts: [closing("2026-03-20")] })).closingDate).toBeNull();
    expect(planApply(ctx({ senderWorkRole: "lawyer" }, { facts: [closing("2026-03-20", false)] })).closingDate).toBeNull();
  });
  it("L: an empty AR date is still filled without a stored work contact", () => {
    const deal: DealSnapshot = { kind: "pipeline", id: "d1", expectedCloseDate: null, estimatedPrice: null };
    expect(planApply(ctx({ deal, senderWorkRole: null }, { facts: [closing("2026-03-20")] })).closingDate).toMatchObject({ action: "fill" });
  });

  it("M3: the new client's email is the sender's address; phone only when newPerson's email is the sender's", () => {
    const lead = (np: { email: string | null; phone: string | null }) => ({
      senderRole: "new_lead" as const,
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: { name: "Pat Made", company: null, ...np } },
    });
    expect(planApply(ctx({ fromAddress: "pat@example.test" }, lead({ email: "Pat@Example.TEST", phone: "506-555-0100" }))).client).toEqual({
      kind: "create", name: "Pat Made", email: "pat@example.test", phone: "506-555-0100",
    });
    expect(planApply(ctx({ fromAddress: "pat@example.test" }, lead({ email: null, phone: "506-555-0100" }))).client).toEqual({
      kind: "create", name: "Pat Made", email: "pat@example.test", phone: null,
    });
  });

  it("M4: sent mail makes no notes or follow-ups, inbox mail does", () => {
    const uo = {
      senderRole: "client" as const,
      contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null },
      personalDetails: [{ detail: "likes golf", followUpOn: "2026-03-02", quote: "likes golf" }],
    };
    const sent = planApply(ctx({ folder: "sent" }, uo));
    expect(sent.timeline).not.toBeNull();
    expect(sent.notes).toEqual([]);
    expect(sent.followUps).toEqual([]);
    expect(planApply(ctx({}, uo)).notes).toHaveLength(1);
  });

  it("M5: a receipt in US dollars asks", () => {
    for (const r of [
      receipt({ quote: "total $10.00 USD hst $1.30" }),
      receipt({ total: "US$10.00", quote: "total US$10.00 hst $1.30" }),
      receipt({ quote: "total $10.00 (U.S.) hst $1.30" }),
      receipt({ quote: "total $10.00 usd hst $1.30" }),
    ]) {
      expect(planApply(ctx({}, { ...bill, receipt: r })).receipt).toEqual(ask);
      expect(planApply(ctx({ vendorRule: "business" }, { ...bill, receipt: r })).receipt).toEqual(ask);
    }
  });
});

describe("vendorKey", () => {
  it("matches combining accents to composed", () => {
    expect(vendorKey("Cafe\u0301 Lte\u0301e")).toBe(vendorKey("Caf\u00e9 Lt\u00e9e"));
  });
  it("normalises", () => {
    expect(vendorKey("Staples Canada Inc.")).toBe(vendorKey("staples canada"));
    expect(vendorKey("Café Ltée")).toBe("café");
  });

  it("re-review 1: a newPerson whose email is not the sender's is not created; one unsure_match instead", () => {
    const lead = (email: string | null, over: Partial<MailUnderstanding> = {}) => ({
      senderRole: "new_lead" as const,
      deal: { ref: null, evidence: "" },
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: { name: "Pat Made", email, phone: "506-555-0100", company: null } },
      ...over,
    });
    for (const [from, email] of [["leads@portal.example.test", "pat@example.test"], [null, "pat@example.test"]] as const) {
      const p = planApply(ctx({ fromAddress: from }, lead(email)));
      expect(p.client).toBeNull();
      expect(p.timeline).toBeNull();
      expect(p.flags).toEqual([
        { kind: "unsure_match", title: "Check this match: Re: 10 Example Court", details: { reason: "low confidence", contact: "high", deal: "high" } },
      ]);
    }
    // With a low-confidence deal too: still one flag.
    const both = planApply(ctx({ fromAddress: "leads@portal.example.test" }, lead("pat@example.test", { deal: { ref: { pipelineDealId: "d1" }, evidence: "" }, confidence: { contact: "high", deal: "low" } })));
    expect(both.flags.filter((f) => f.kind === "unsure_match")).toHaveLength(1);
    // Null or the same address: created as before, no flag.
    expect(planApply(ctx({ fromAddress: "pat@example.test" }, lead(null))).client).toMatchObject({ kind: "create", email: "pat@example.test", phone: null });
    expect(planApply(ctx({ fromAddress: "pat@example.test" }, lead("PAT@example.test"))).client).toMatchObject({ kind: "create", phone: "506-555-0100" });
    expect(planApply(ctx({ fromAddress: "pat@example.test" }, lead("PAT@example.test"))).flags).toEqual([]);
  });

  it("re-review 7: more ways of writing US dollars ask", () => {
    const bill = { senderRole: "receipt_or_bill" as const, deal: { ref: null, evidence: "" } };
    const ask = { decision: "ask", decidedBy: "assistant" };
    for (const quote of ["total $10.00 US dollars hst $1.30", "total US $10.00 hst $1.30", "total 10.00 $ US hst $1.30", "total USD$10.00 hst $1.30", "TOTAL $10.00 us DOLLARS hst $1.30"]) {
      expect(planApply(ctx({}, { ...bill, receipt: receipt({ quote }) })).receipt).toEqual(ask);
    }
    expect(planApply(ctx({}, { ...bill, receipt: receipt({ quote: "total $10.00 hst $1.30 used" }) })).receipt).toEqual({ decision: "business", decidedBy: "assistant" });
  });
});

describe("planApply: leads", () => {
  const LEAD = {
    name: "Sam Sample",
    email: "sam.sample@example.test",
    phone: "(506) 555-0142",
    property: "10 Example Court",
    message: "I would like to see it this weekend.",
    side: "buyer" as const,
    source: "REALTOR.ca",
  };
  const leadMail = (over: Partial<MailUnderstanding> = {}, l: Partial<typeof LEAD> | null = {}): Partial<MailUnderstanding> => ({
    senderRole: "new_lead",
    deal: { ref: null, evidence: "" },
    contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null },
    lead: l ? { ...LEAD, ...l } : null,
    replyOwed: true,
    draftReply: "Hi Sam, thanks for reaching out about 10 Example Court.",
    ...over,
  });
  const fromSource = { fromAddress: "leads@followupboss.com", fromName: "Follow Up Boss", subject: "Lead assigned - Sam Sample", leadSource: true, receivedDay: "2026-12-14" };

  it("a lead from a lead source creates the client with the lead's details, online source and side", () => {
    const p = planApply(ctx(fromSource, leadMail()));
    expect(p.client).toEqual({
      kind: "create", name: "Sam Sample", email: "sam.sample@example.test", phone: "(506) 555-0142", leadSource: "online", side: "buyer",
    });
    expect(p.flags).toEqual([]);
  });

  it("a referral source is a referral lead; an unknown side is left out", () => {
    const p = planApply(ctx(fromSource, leadMail({}, { source: "ReferralExchange", side: "unknown" as never })));
    expect(p.client).toEqual({ kind: "create", name: "Sam Sample", email: "sam.sample@example.test", phone: "(506) 555-0142", leadSource: "referral" });
    const seller = planApply(ctx(fromSource, leadMail({}, { side: "seller" as never, source: null as never })));
    expect(seller.client).toMatchObject({ leadSource: "online", side: "seller" });
  });

  it("a lead matched to a client on file uses that client when its stored email is the lead's", () => {
    const matched = leadMail({ contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null } });
    const p = planApply(ctx({ ...fromSource, matchedClientEmail: "SAM.Sample@example.test" }, matched));
    expect(p.client).toEqual({ kind: "existing", id: "c1" });
    expect(p.followUps).toEqual([{ title: "Contact Sam Sample", dueDate: "2026-12-14", priority: "high" }]);
  });

  it("a matched client that is not the lead (the forwarder, from the cc line) is ignored: the lead is created", () => {
    const matched = leadMail({ contact: { matchedClientId: "c-erin", matchedWorkContactId: null, newPerson: null } });
    for (const matchedClientEmail of ["erin@team.example.test", null]) {
      const p = planApply(ctx({ ...fromSource, matchedClientEmail }, matched));
      expect(p.client).toMatchObject({ kind: "create", name: "Sam Sample", email: "sam.sample@example.test" });
    }
    // No email for the lead: never the matched client either.
    const noEmail = planApply(ctx({ ...fromSource, matchedClientEmail: "erin@team.example.test" }, leadMail({ contact: matched.contact }, { email: null as never })));
    expect(noEmail.client).toMatchObject({ kind: "create", name: "Sam Sample", email: null });
  });

  it("a lead not from a lead source never takes the new-person branch, even with the sender as newPerson", () => {
    const sender = { name: "Erin Leader", email: "erin@team.example.test", phone: null, company: null };
    const p = planApply(ctx(
      { ...fromSource, leadSource: false, fromAddress: "erin@team.example.test" },
      leadMail({ contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: sender } }),
    ));
    expect(p.client).toBeNull();
    expect(p.flags.map((f) => f.kind)).toEqual(["unsure_match"]);
    // With no newPerson at all: still the flag, so the lead is not lost.
    const bare = planApply(ctx({ ...fromSource, leadSource: false, fromAddress: "erin@team.example.test" }, leadMail()));
    expect(bare.client).toBeNull();
    expect(bare.flags.map((f) => f.kind)).toEqual(["unsure_match"]);
  });

  it("a lead who is the sender (their email is the from address) takes the sender path as before", () => {
    const self = { ...fromSource, leadSource: false, fromAddress: "Sam.Sample@example.test", fromName: "Sam Sample", subject: "Can I see 10 Example Court?" };
    const p = planApply(ctx(self, leadMail()));
    expect(p.client).toEqual({ kind: "create", name: "Sam Sample", email: "Sam.Sample@example.test", phone: "(506) 555-0142" });
    expect(p.flags).toEqual([]);
    expect(p.timeline).toEqual({ line: "Email from Sam: Can I see 10 Example Court?" });
    expect(p.followUps).toEqual([]);
  });

  it("writes the lead's timeline line, note and a high-priority follow-up due the day it arrived", () => {
    const p = planApply(ctx(fromSource, leadMail({ personalDetails: [{ detail: "Has a dog", followUpOn: null, quote: "we have a dog" }] })));
    expect(p.timeline).toEqual({ line: "Lead from REALTOR.ca: 10 Example Court" });
    expect(p.notes).toEqual([
      { text: 'New lead from REALTOR.ca, asking about 10 Example Court. Their message: "I would like to see it this weekend."' },
      { text: "Has a dog" },
    ]);
    expect(p.followUps).toEqual([{ title: "Contact Sam Sample", dueDate: "2026-12-14", priority: "high" }]);
  });

  it("with no source, property or message the lines fall back to the subject", () => {
    const p = planApply(ctx(fromSource, leadMail({}, { source: null as never, property: null as never, message: null as never })));
    expect(p.timeline).toEqual({ line: "Lead: Lead assigned - Sam Sample" });
    expect(p.notes).toEqual([{ text: "New lead." }]);
  });

  it("a lead from a sender that is not a lead source keeps today's unsure_match, with no client", () => {
    const np = { name: "Sam Sample", email: "sam.sample@example.test", phone: null, company: null };
    const p = planApply(ctx({ ...fromSource, leadSource: false }, leadMail({ contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: np } })));
    expect(p.client).toBeNull();
    expect(p.timeline).toBeNull();
    expect(p.notes).toEqual([]);
    expect(p.followUps).toEqual([]);
    expect(p.flags.map((f) => f.kind)).toEqual(["unsure_match"]);
    // Exactly what the same email without a lead plans.
    const without = planApply(ctx({ ...fromSource, leadSource: false }, leadMail({ contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: np } }, null)));
    expect(p).toEqual(without);
  });

  it("no lead from sent mail or with a low contact confidence", () => {
    expect(planApply(ctx({ ...fromSource, folder: "sent" }, leadMail())).client).toBeNull();
    const low = planApply(ctx(fromSource, leadMail({ confidence: { contact: "low", deal: "high" } })));
    expect(low.client).toBeNull();
    expect(low.followUps).toEqual([]);
  });
});

describe("planApply: notice-only senders (Touchbase)", () => {
  const touchbase = { fromAddress: "touchbase@telmatik.com", fromName: "Touchbase", subject: "Showing confirmation - Jo Agent, Sample Realty" };

  it("never creates a client from the sender, and raises no flag for a person named in it", () => {
    const np = { name: "Touchbase", email: "touchbase@telmatik.com", phone: null, company: null };
    for (const senderRole of ["new_lead", "client", "co_op_agent"] as const) {
      const p = planApply(ctx(touchbase, { senderRole, deal: { ref: null, evidence: "" }, contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: np } }));
      expect(p.client).toBeNull();
      expect(p.timeline).toBeNull();
      expect(p.flags).toEqual([]);
    }
  });

  it("a lead in it (even marked a lead source) is never a client nor a flag", () => {
    const lead = { name: "Jo Buyer", email: "jo@example.test", phone: null, property: "10 Example Court", message: null, side: "buyer" as const, source: null };
    for (const leadSource of [false, true]) {
      const p = planApply(ctx({ ...touchbase, leadSource }, { senderRole: "new_lead", deal: { ref: null, evidence: "" }, lead }));
      expect(p.client).toBeNull();
      expect(p.followUps).toEqual([]);
      expect(p.flags).toEqual([]);
    }
  });

  it("the deal side still applies as for any email: a closing date from the body fills an empty one", () => {
    const p = planApply(ctx({ ...touchbase, deal: { kind: "pipeline", id: "d1", expectedCloseDate: null, estimatedPrice: null } }, { senderRole: "co_op_agent", facts: [closing("2026-03-20")] }));
    expect(p.closingDate).toMatchObject({ action: "fill", date: "2026-03-20" });
  });
});
