import { describe, expect, it } from "vitest";
import { applyConditionsToChecklist, conditionRows } from "@agent-runway/core/lib/deal-documents/conditions";
import { checklistFor, checklistStatus } from "@agent-runway/core/lib/deal-documents/checklist";
import type { DealCondition, DealDocument } from "@agent-runway/core/types/database";
import {
  READING_APS_LINE,
  apsReadingLine,
  conditionCardLayout,
  conditionEmailNotes,
  type ConditionEmailFlag,
  conditionStatusChip,
  documentNote,
  governingHeading,
  noSignedApsLine,
  shortDate,
  supportingLine,
} from "@/components/deal-documents/condition-view";

function cond(over: Partial<DealCondition>): DealCondition {
  return {
    id: "c1", user_id: "u", deal_file_id: "f", kind: "inspection", label: "Home inspection",
    benefits: "buyer", deadline: "2026-03-03", deadline_text: null, clause_quote: "Subject to inspection.",
    status: "open", source_document_id: null, satisfied_by_document_id: null, satisfied_on: null,
    alert_sent_at: null, created_at: "", updated_at: "", ...over,
  };
}
const doc = (over: Partial<DealDocument>) => ({ doc_type: "other", read_status: "read", summary: null, ...over }) as DealDocument;

describe("deal documents sheet: conditions view", () => {
  const rows = conditionRows(
    [
      cond({}),
      cond({ id: "c2", kind: "financing", label: "Financing", deadline: "2026-03-10", clause_quote: "Subject to financing.", status: "waived", satisfied_on: "2026-03-05" }),
    ],
    ["mortgage_commitment"],
  );

  it("shows label, deadline, status chip and supporting document state", () => {
    const [inspection, financing] = rows;
    expect(inspection.condition.label).toBe("Home inspection");
    expect(inspection.deadlineLabel).toBe("Due 3 Mar 2026");
    expect(conditionStatusChip(inspection)).toBe("Open");
    expect(supportingLine(inspection)).toBe("Home inspection report: missing");
    expect(conditionStatusChip(financing)).toBe("Waived 5 Mar 2026");
    expect(supportingLine(financing)).toBe("Mortgage commitment: on file");
    expect(inspection.condition.clause_quote).toBe("Subject to inspection.");
  });

  it("builds Fulfilled chips from the string parts", () => {
    const [r] = conditionRows([cond({ status: "fulfilled", satisfied_on: "2026-03-12" })], []);
    expect(conditionStatusChip(r)).toBe("Fulfilled 12 Mar 2026");
    expect(shortDate("garbage")).toBeNull();
  });

  it("drops the static Water potability test once conditions replace the folder", () => {
    const items = checklistFor({ side: "buyer", rural: true, condo: false, newConstruction: false });
    expect(checklistStatus(items, [], []).some((c) => c.item.label === "Water potability test")).toBe(true);
    const applied = checklistStatus(applyConditionsToChecklist(items, rows.map((r) => r.condition)), [], []);
    expect(applied.some((c) => c.item.label === "Water potability test")).toBe(false);
  });

  it("says the APS is being read only while one is pending and unread", () => {
    expect(apsReadingLine(false, [doc({ doc_type: "aps", read_status: "pending" })])).toBe(READING_APS_LINE);
    expect(apsReadingLine(true, [doc({ doc_type: "aps", read_status: "pending" })])).toBeNull();
    expect(apsReadingLine(false, [doc({ doc_type: "survey", read_status: "pending" })])).toBeNull();
  });

  it("shows Reading… while pending, else the summary", () => {
    expect(documentNote(doc({ read_status: "pending" }))).toBe("Reading…");
    expect(documentNote(doc({ summary: "Offer on 12 Elm St." }))).toBe("Offer on 12 Elm St.");
    expect(documentNote(doc({}))).toBeNull();
  });

  it("puts supporting and waiver documents in the card and hides the duplicate rows", () => {
    const docs = [
      doc({ id: "d1", doc_type: "home_inspection" }),
      doc({ id: "d2", doc_type: "fulfillment_waiver" }),
      doc({ id: "d3", doc_type: "fulfillment_waiver" }),
    ] as DealDocument[];
    const r = conditionRows(
      [cond({ status: "fulfilled", satisfied_on: "2026-03-12", satisfied_by_document_id: "d2" })],
      ["home_inspection"],
    );
    const layout = conditionCardLayout(r, docs);
    expect(layout.hiddenItemIds.has("home_inspection")).toBe(true);
    expect(layout.docsByCondition.get("c1")?.map((d) => d.id)).toEqual(["d1", "d2"]);
    expect(layout.claimedDocIds.has("d3")).toBe(false);
  });
});

describe("deal documents sheet: governing agreement lines", () => {
  it("names the acceptance date, or says signed agreement when it is unknown", () => {
    expect(governingHeading({ acceptanceDate: "2026-02-11" })).toBe("Conditions from the agreement accepted 11 Feb 2026");
    expect(governingHeading({ acceptanceDate: null })).toBe("Conditions from the signed agreement");
  });

  it("says no signed agreement only with no governing one and a read APS on file", () => {
    const line = "No signed Agreement of Purchase and Sale on file yet.";
    expect(noSignedApsLine(null, [doc({ doc_type: "aps", read_status: "read" })])).toBe(line);
    expect(noSignedApsLine(null, [doc({ doc_type: "aps", read_status: "pending" })])).toBeNull();
    expect(noSignedApsLine(null, [doc({ doc_type: "amendment", read_status: "read" })])).toBeNull();
    expect(noSignedApsLine({}, [doc({ doc_type: "aps", read_status: "read" })])).toBeNull();
  });

  it("says nothing while the file is held: an agreement read before waits to be read again", () => {
    const unsigned = doc({ doc_type: "aps", read_status: "read", reading: { coSigned: false } });
    expect(noSignedApsLine(null, [unsigned])).toBe("No signed Agreement of Purchase and Sale on file yet.");
    const waiting = doc({ id: "d2", doc_type: "aps", read_status: "pending", reading: { coSigned: true } });
    expect(noSignedApsLine(null, [unsigned, waiting])).toBeNull();
    const legacy = doc({ id: "d3", doc_type: "amendment", read_status: "failed", reading: { acceptanceDate: "2026-02-11" } });
    expect(noSignedApsLine(null, [unsigned, legacy])).toBeNull();
  });
});

describe("deal documents sheet: an email says a condition is met", () => {
  const flag = (over: Partial<ConditionEmailFlag>): ConditionEmailFlag => ({
    id: "fl1", kind: "condition_fulfilled", value: "Financing condition fulfilled",
    quote: "The buyers' mortgage has been approved.", fromName: "Pat Example", fromAddress: "pat@example.com",
    // 02:30 UTC on the 13th is still the 12th in Atlantic time.
    receivedAt: "2026-03-13T02:30:00Z", subject: "Re: 10 Example Court", ...over,
  });
  const open = conditionRows(
    [
      cond({}),
      cond({ id: "c2", kind: "financing", label: "Financing", deadline: "2026-03-10" }),
      cond({ id: "c3", kind: "septic", label: "Septic inspection", deadline: "2026-03-11" }),
    ],
    [],
  );
  const byId = (id: string) => open.find((r) => r.condition.id === id)!;

  it("marks the one open condition the email is about 'Check by hand', and it stays open", () => {
    const { byCondition, unplaced } = conditionEmailNotes(open, [flag({})]);
    expect(unplaced).toEqual([]);
    expect([...byCondition.keys()]).toEqual(["c2"]);
    const [note] = byCondition.get("c2")!;
    expect(note.lead).toBe("Email from Pat Example, 12 Mar 2026, says it is fulfilled:");
    expect(note.quote).toBe("The buyers' mortgage has been approved.");
    expect(note.missing).toBe("No signed Fulfillment on file yet.");
    expect(note.subject).toBe("Re: 10 Example Court");
    expect(conditionStatusChip(byId("c2"), true)).toBe("Check by hand");
    expect(byId("c2").status).toBe("open");
    expect(conditionStatusChip(byId("c1"))).toBe("Open");
  });

  it("a waiver email asks for the Waiver, and falls back to the address and the value", () => {
    const { byCondition } = conditionEmailNotes(open, [
      flag({ kind: "condition_waived", value: "Buyer waives the septic condition", quote: " ", fromName: null, receivedAt: null }),
    ]);
    const [note] = byCondition.get("c3")!;
    expect(note.lead).toBe("Email from pat@example.com says it is waived:");
    expect(note.quote).toBe("Buyer waives the septic condition");
    expect(note.missing).toBe("No signed Waiver on file yet.");
  });

  it("'septic inspection' is the septic condition, not the home inspection", () => {
    const { byCondition, unplaced } = conditionEmailNotes(open, [flag({ value: "Septic inspection condition fulfilled", quote: "The septic passed." })]);
    expect([...byCondition.keys()]).toEqual(["c3"]);
    expect(unplaced).toEqual([]);
  });

  it("never guesses: an email about no condition, or about two, is listed unplaced", () => {
    const none = conditionEmailNotes(open, [flag({ value: "Conditions have been met", quote: "All conditions are now met." })]);
    expect(none.byCondition.size).toBe(0);
    expect(none.unplaced).toHaveLength(1);
    const two = conditionEmailNotes(open, [flag({ value: "Financing and septic conditions fulfilled", quote: "Mortgage approved and the septic passed." })]);
    expect(two.byCondition.size).toBe(0);
    expect(two.unplaced).toHaveLength(1);
  });

  it("a condition already fulfilled or waived takes no note, and with none open nothing shows", () => {
    const closed = conditionRows(
      [cond({ id: "c2", kind: "financing", label: "Financing", status: "fulfilled", satisfied_on: "2026-03-12" })],
      [],
    );
    const out = conditionEmailNotes(closed, [flag({})]);
    expect(out.byCondition.size).toBe(0);
    expect(out.unplaced).toEqual([]);
    expect(conditionStatusChip(closed[0]!, true)).toBe("Fulfilled 12 Mar 2026");
  });

  it("two emails about the same condition both show on it", () => {
    const { byCondition } = conditionEmailNotes(open, [flag({}), flag({ id: "fl2", quote: "Financing is firm." })]);
    expect(byCondition.get("c2")!.map((n) => n.flagId)).toEqual(["fl1", "fl2"]);
  });
});
