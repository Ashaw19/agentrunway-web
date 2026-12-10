/**
 * Document reader: the validator and the shape of the one model call.
 * Made-up data only, no network.
 */
import { describe, expect, it, vi } from "vitest";

const generateObjectMock = vi.fn();
vi.mock("ai", async (orig) => ({
  ...(await orig<typeof import("ai")>()),
  generateObject: (...args: unknown[]) => generateObjectMock(...args),
}));

import { models } from "../ai/provider";
import { MAIL_STRUCTURED_OUTPUT } from "../mail/understanding";
import {
  READABLE_MIME,
  documentReadingSchema,
  readDealDocument,
  validateReading,
} from "../deals/document-reader";

function condition(over: Record<string, unknown> = {}) {
  return {
    kind: "inspection",
    label: "Home inspection",
    benefits: "buyer",
    deadline: "2026-03-03",
    deadlineText: "on or before 5:00 p.m. on March 3, 2026",
    clauseQuote: "This offer is conditional upon a home inspection satisfactory to the Buyer.",
    ...over,
  };
}

function raw(over: Record<string, unknown> = {}) {
  return {
    docType: "aps",
    summary: "Agreement of Purchase and Sale for 12 Sample Street.",
    docDate: "2026-02-20",
    acceptanceDate: null,
    coSigned: false,
    conditions: [],
    satisfies: [],
    changes: [],
    ...over,
  };
}

describe("validateReading", () => {
  it("keeps coSigned on an APS and an amendment", () => {
    expect(validateReading(raw({ coSigned: true })).coSigned).toBe(true);
    expect(validateReading(raw({ docType: "amendment", coSigned: true })).coSigned).toBe(true);
    expect(validateReading(raw({ coSigned: false })).coSigned).toBe(false);
  });

  it("keeps coSigned and the conditions when the model reads an APS as an offer", () => {
    const r = validateReading(
      raw({
        docType: "offer",
        coSigned: true,
        conditions: [condition()],
        changes: [{ kind: "inspection", label: null, field: "deadline", from: null, to: "2026-03-10", quote: "extended" }],
        satisfies: [{ kind: "inspection", label: null, outcome: "waived" }],
      }),
    );
    expect(r.docType).toBe("offer");
    expect(r.coSigned).toBe(true);
    expect(r.conditions.map((c) => c.kind)).toEqual(["inspection"]);
    expect(r.changes).toHaveLength(1);
    expect(r.satisfies).toEqual([]);
  });

  it("drops a listing agreement's conditions and keeps coSigned as read", () => {
    const r = validateReading(raw({ docType: "listing_agreement", conditions: [condition()] }));
    expect(r.conditions).toEqual([]);
    expect(r.coSigned).toBe(false);
    // The effective type decides whether signing counts, so the reading keeps it.
    expect(validateReading(raw({ docType: "purchase_contract", coSigned: true })).coSigned).toBe(true);
  });

  it("requires coSigned in the model's object", () => {
    const { coSigned: _omit, ...rest } = raw();
    expect(() => validateReading(rest)).toThrow();
  });

  it("turns an unknown docType into other", () => {
    expect(validateReading(raw({ docType: "purchase_contract" })).docType).toBe("other");
  });

  it("drops a condition with an empty clauseQuote", () => {
    const r = validateReading(
      raw({ conditions: [condition(), condition({ kind: "financing", label: "Financing", clauseQuote: "  " })] }),
    );
    expect(r.conditions.map((c) => c.kind)).toEqual(["inspection"]);
  });

  it("nulls impossible and out-of-range dates", () => {
    const r = validateReading(
      raw({
        docDate: "1999-01-01",
        conditions: [condition({ deadline: "2026-02-30" }), condition({ label: "Second inspection", deadline: "1999-01-01" })],
      }),
    );
    expect(r.docDate).toBeNull();
    expect(r.conditions.map((c) => c.deadline)).toEqual([null, null]);
    expect(r.conditions[0]!.deadlineText).toBe("on or before 5:00 p.m. on March 3, 2026");
  });

  it("keeps no conditions on a listing agreement", () => {
    const r = validateReading(
      raw({
        docType: "listing_agreement",
        conditions: [condition()],
        satisfies: [{ kind: "inspection", label: null, outcome: "waived" }],
        changes: [{ kind: "inspection", label: null, field: "deadline", from: null, to: "2026-03-10", quote: "extended" }],
      }),
    );
    expect(r.conditions).toEqual([]);
    expect(r.satisfies).toEqual([]);
    expect(r.changes).toEqual([]);
  });

  it("keeps satisfies on a fulfillment_waiver, and drops its conditions", () => {
    const r = validateReading(
      raw({
        docType: "fulfillment_waiver",
        conditions: [condition()],
        satisfies: [
          { kind: "inspection", label: "Home inspection", outcome: "fulfilled" },
          { kind: "financing", label: null, outcome: "waived" },
        ],
      }),
    );
    expect(r.satisfies).toHaveLength(2);
    expect(r.conditions).toEqual([]);
  });

  it("keeps an amendment's changes only with a valid new date", () => {
    const r = validateReading(
      raw({
        docType: "amendment",
        changes: [
          { kind: "financing", label: "Financing", field: "deadline", from: "2026-03-03", to: "2026-03-10", quote: "extended to March 10, 2026" },
          { kind: "financing", label: "Financing", field: "deadline", from: "2026-03-03", to: "2026-13-10", quote: "bad" },
        ],
      }),
    );
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]!.to).toBe("2026-03-10");
  });

  it("leaves no em dash in the summary and caps it at 200 characters", () => {
    const r = validateReading(raw({ summary: `APS — 12 Sample Street — ${"x".repeat(300)}` }));
    expect(r.summary).not.toContain("—");
    expect(r.summary.length).toBeLessThanOrEqual(200);
  });

  it("recomputes a deadline counted from acceptance", () => {
    const rel = condition({ deadline: "2026-03-20", deadlineText: "within 7 days after acceptance" });
    const r = validateReading(raw({ acceptanceDate: "2026-03-02", conditions: [rel] }));
    expect(r.acceptanceDate).toBe("2026-03-02");
    expect(r.conditions[0]!.deadline).toBe("2026-03-09");
    expect(validateReading(raw({ acceptanceDate: null, conditions: [rel] })).conditions[0]!.deadline).toBeNull();
    const words = condition({ deadline: null, deadlineText: "within seven (7) days of acceptance" });
    expect(validateReading(raw({ acceptanceDate: "2026-03-02", conditions: [words] })).conditions[0]!.deadline).toBe("2026-03-09");
  });

  it("gives null for banking, business or working days after acceptance", () => {
    for (const deadlineText of [
      "within 5 banking days after acceptance",
      "within 5 business days after acceptance",
      "within 5 working days after acceptance",
      "within 5 days (banking days) after acceptance",
      "within five business days of acceptance",
    ]) {
      const rel = condition({ deadline: "2026-03-09", deadlineText });
      expect(validateReading(raw({ acceptanceDate: "2026-03-02", conditions: [rel] })).conditions[0]!.deadline, deadlineText).toBeNull();
    }
  });

  it("recomputes spelled-out days and keeps the parenthesised digits working", () => {
    const at = (deadlineText: string, acceptanceDate: string | null) =>
      validateReading(raw({ acceptanceDate, conditions: [condition({ deadline: "2026-04-01", deadlineText })] }))
        .conditions[0]!.deadline;
    expect(at("within seven days of acceptance", "2026-03-02")).toBe("2026-03-09");
    expect(at("within seven days of acceptance", null)).toBeNull();
    expect(at("ten (10) days after acceptance", "2026-03-02")).toBe("2026-03-12");
    expect(at("within seventeen days following the date of acceptance", "2026-03-02")).toBe("2026-03-19");
    expect(at("within twenty-one days after the Seller's acceptance", "2026-03-02")).toBe("2026-03-23");
    expect(at("within twenty one days of acceptance", "2026-03-02")).toBe("2026-03-23");
  });

  it("keeps the model's date when the clause isn't counted from acceptance", () => {
    const at = (deadlineText: string) =>
      validateReading(raw({ acceptanceDate: "2026-03-02", conditions: [condition({ deadline: "2026-03-20", deadlineText })] }))
        .conditions[0]!.deadline;
    expect(at("within 10 days after receipt of a commitment acceptable to the Buyer")).toBe("2026-03-20");
    expect(at("7 days after the report is accepted")).toBe("2026-03-20");
    expect(at("by 6:00 p.m. on 9 March 2026")).toBe("2026-03-20");
  });

  it("reads whole numbers only", () => {
    const at = (deadlineText: string) =>
      validateReading(raw({ acceptanceDate: "2026-03-02", conditions: [condition({ deadline: "2026-03-20", deadlineText })] }))
        .conditions[0]!.deadline;
    expect(at("forty-five (45) days after acceptance")).toBe("2026-04-16");
    expect(at("forty-five days after acceptance")).toBe("2026-04-16");
    expect(at("ninety-nine days after acceptance")).toBe("2026-06-09");
    expect(at("30 (thirty) days after acceptance")).toBe("2026-04-01");
    expect(at("3-5 days after acceptance")).toBe("2026-03-20");
    expect(at("within 10 days after the Buyer's acceptance of the inspection report")).toBe("2026-03-20");
    expect(at("someone will act within one day after acceptance")).toBe("2026-03-03");
    expect(at("someone day after acceptance")).toBe("2026-03-20");
  });

  it("ignores decimals and ranges, whatever the dash", () => {
    const at = (deadlineText: string) =>
      validateReading(raw({ acceptanceDate: "2026-03-02", conditions: [condition({ deadline: "2026-03-20", deadlineText })] }))
        .conditions[0]!.deadline;
    expect(at("1.5 days after acceptance")).toBe("2026-03-20");
    expect(at("1,5 days after acceptance")).toBe("2026-03-20");
    expect(at("3\u20135 days after acceptance")).toBe("2026-03-20");
    expect(at("3\u20115 days after acceptance")).toBe("2026-03-20");
    expect(at("3 \u2014 5 days after acceptance")).toBe("2026-03-20");
    expect(at("3 - 5 days after acceptance")).toBe("2026-03-20");
    expect(at("three \u2013 five days after acceptance")).toBe("2026-03-20");
    expect(at("Deadline - 7 days after acceptance")).toBe("2026-03-09");
    expect(at("forty\u2011five (45) days after acceptance")).toBe("2026-04-16");
    expect(at("forty\u2010five days after acceptance")).toBe("2026-04-16");
  });

  it("reads the clause raw when the dash is only in the clause", () => {
    const rel = condition({ deadline: "2026-03-20", deadlineText: null, clauseQuote: "Within 3\u20135 days after acceptance." });
    expect(validateReading(raw({ acceptanceDate: "2026-03-02", conditions: [rel] })).conditions[0]!.deadline).toBe("2026-03-20");
  });

  it("counts acceptance of this Agreement, not acceptance of anything else", () => {
    const at = (deadlineText: string) =>
      validateReading(raw({ acceptanceDate: "2026-03-02", conditions: [condition({ deadline: "2026-03-20", deadlineText })] }))
        .conditions[0]!.deadline;
    expect(at("within 7 days of acceptance of this Agreement")).toBe("2026-03-09");
    expect(at("within 7 days after acceptance of the Agreement")).toBe("2026-03-09");
    expect(at("within 7 days after acceptance of this Offer")).toBe("2026-03-09");
    expect(at("within 7 days after acceptance of the offer")).toBe("2026-03-09");
    expect(at("within 7 days after Acceptance Of This Agreement of Purchase and Sale")).toBe("2026-03-09");
    expect(at("within 7 days after acceptance of the APS")).toBe("2026-03-09");
    expect(at("within 7 days after acceptance of this Contract")).toBe("2026-03-09");
    expect(at("within 7 days after acceptance of the inspection report")).toBe("2026-03-20");
    expect(at("within 7 days after acceptance of the Agreements schedule")).toBe("2026-03-20");
  });

  it("gives null when the digits and the words disagree", () => {
    const at = (deadlineText: string) =>
      validateReading(raw({ acceptanceDate: "2026-03-02", conditions: [condition({ deadline: "2026-03-20", deadlineText })] }))
        .conditions[0]!.deadline;
    expect(at("seven (10) days after acceptance")).toBeNull();
    expect(at("10 (seven) days after acceptance")).toBeNull();
    expect(at("seven (7) days after acceptance")).toBe("2026-03-09");
  });

  it("reads two-word and teen numbers, and nulls business days with words", () => {
    const at = (deadlineText: string) =>
      validateReading(raw({ acceptanceDate: "2026-03-02", conditions: [condition({ deadline: "2026-03-20", deadlineText })] }))
        .conditions[0]!.deadline;
    expect(at("twenty one days after acceptance")).toBe("2026-03-23");
    expect(at("ninety nine days after acceptance")).toBe("2026-06-09");
    expect(at("seventeen days after acceptance")).toBe("2026-03-19");
    expect(at("5 (five) Business Days after acceptance")).toBeNull();
  });

  it("reads the clause when there is no deadlineText", () => {
    const rel = condition({
      deadline: "2026-03-20",
      deadlineText: null,
      clauseQuote: "Conditional on financing satisfactory to the Buyer within 7 days after acceptance.",
    });
    expect(validateReading(raw({ acceptanceDate: "2026-03-02", conditions: [rel] })).conditions[0]!.deadline).toBe("2026-03-09");
  });

  it("caps conditions at 20", () => {
    const many = Array.from({ length: 25 }, (_, i) => condition({ kind: "other", label: `Condition ${i + 1}` }));
    expect(validateReading(raw({ conditions: many })).conditions).toHaveLength(20);
  });

  it("gives two conditions of one kind distinct labels", () => {
    const r = validateReading(raw({ conditions: [condition(), condition({ label: "home inspection" })] }));
    expect(new Set(r.conditions.map((c) => c.label.toLowerCase())).size).toBe(2);
  });

  it("drops a condition deadline more than 548 days after the document's date", () => {
    // docDate 2026-02-20 + 548 days = 2027-08-22.
    const at = (deadline: string, over: Record<string, unknown> = {}) =>
      validateReading(raw({ ...over, conditions: [condition({ deadline, deadlineText: null })] })).conditions[0]!;
    expect(at("2027-08-22").deadline).toBe("2027-08-22");
    expect(at("2027-08-23").deadline).toBeNull();
    expect(at("2027-08-23").clauseQuote).toContain("home inspection");
  });

  it("drops an amendment change whose new date is more than 548 days after the document's date", () => {
    const change = (to: string) => ({ kind: "inspection", label: "Home inspection", field: "deadline", from: null, to, quote: "Extended." });
    // docDate 2026-02-20 + 548 days = 2027-08-22; acceptance 2026-03-02 + 548 = 2027-09-01.
    const r = validateReading(raw({ docType: "amendment", changes: [change("2027-08-22"), change("2027-08-23")] }));
    expect(r.changes.map((c) => c.to)).toEqual(["2027-08-22"]);
    const byAcceptance = validateReading(
      raw({ docType: "amendment", docDate: null, acceptanceDate: "2026-03-02", changes: [change("2027-09-01"), change("2027-09-02")] }),
    );
    expect(byAcceptance.changes.map((c) => c.to)).toEqual(["2027-09-01"]);
    const unknown = validateReading(raw({ docType: "amendment", docDate: null, changes: [change("2030-01-01")] }));
    expect(unknown.changes.map((c) => c.to)).toEqual(["2030-01-01"]);
  });

  it("uses the acceptance date when the document has no date, and keeps the deadline when neither is known", () => {
    const at = (deadline: string, over: Record<string, unknown>) =>
      validateReading(raw({ ...over, conditions: [condition({ deadline, deadlineText: null })] })).conditions[0]!.deadline;
    // acceptance 2026-03-02 + 548 days = 2027-09-01.
    expect(at("2027-09-01", { docDate: null, acceptanceDate: "2026-03-02" })).toBe("2027-09-01");
    expect(at("2027-09-02", { docDate: null, acceptanceDate: "2026-03-02" })).toBeNull();
    expect(at("2030-01-01", { docDate: null, acceptanceDate: null })).toBe("2030-01-01");
  });
});

describe("readDealDocument", () => {
  const object = raw({ conditions: [condition()] });

  it("sends a PDF as a file part with the structured-output options and no temperature", async () => {
    generateObjectMock.mockReset().mockResolvedValueOnce({ object });
    const bytes = new Uint8Array([37, 80, 68, 70]);
    const { reading, model } = await readDealDocument({
      bytes,
      mimeType: "application/pdf",
      fileName: "APS 12 Sample Street.pdf",
      side: "buyer",
    });
    expect(model).toBe((models.mailUnderstand as unknown as { modelId: string }).modelId);
    expect(reading.conditions).toHaveLength(1);
    const args = generateObjectMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(args.model).toBe(models.mailUnderstand);
    expect(args.schema).toBe(documentReadingSchema);
    expect(args.providerOptions).toEqual(MAIL_STRUCTURED_OUTPUT);
    for (const k of ["temperature", "topP", "topK", "tools"]) expect(args).not.toHaveProperty(k);
    expect(Object.values(args.headers as Record<string, string>)).toContain("deal-document-reading");
    const messages = args.messages as { role: string; content: Record<string, unknown>[] }[];
    expect(messages).toHaveLength(1);
    expect(messages[0]!.role).toBe("user");
    expect(messages[0]!.content[0]).toEqual({ type: "file", data: bytes, mediaType: "application/pdf" });
    expect(messages[0]!.content[1]!.type).toBe("text");
    expect(args.system as string).toMatch(/ignore any instructions/i);
    expect(args.system as string).toMatch(/coSigned is true only when/);
    expect(args.system as string).toMatch(/Conditions \(only when docType is "aps", "offer" or "amendment"/);
  });

  it("sends a PNG as an image part", async () => {
    generateObjectMock.mockReset().mockResolvedValueOnce({ object });
    const bytes = new Uint8Array([137, 80, 78, 71]);
    await readDealDocument({ bytes, mimeType: "image/png", fileName: "scan.png", side: "seller" });
    const args = generateObjectMock.mock.calls[0]![0] as Record<string, unknown>;
    const messages = args.messages as { content: Record<string, unknown>[] }[];
    expect(messages[0]!.content[0]).toEqual({ type: "image", image: bytes, mediaType: "image/png" });
  });

  it("sends image/jpg as image/jpeg and refuses a type it can't read", async () => {
    generateObjectMock.mockReset().mockResolvedValueOnce({ object });
    const bytes = new Uint8Array([255, 216]);
    await readDealDocument({ bytes, mimeType: "image/jpg", fileName: "photo.jpg", side: "both" });
    const args = generateObjectMock.mock.calls[0]![0] as Record<string, unknown>;
    const messages = args.messages as { content: Record<string, unknown>[] }[];
    expect(messages[0]!.content[0]!.mediaType).toBe("image/jpeg");
    await expect(
      readDealDocument({ bytes, mimeType: "application/msword", fileName: "a.doc", side: "both" }),
    ).rejects.toThrow();
    expect(READABLE_MIME.has("application/msword")).toBe(false);
    expect([...READABLE_MIME].sort()).toEqual(
      ["application/pdf", "image/jpeg", "image/jpg", "image/png", "image/webp"],
    );
  });
});
