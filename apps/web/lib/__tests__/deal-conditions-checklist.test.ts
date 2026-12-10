import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checklistFor } from "@agent-runway/core/lib/deal-documents/checklist";
import {
  DEAL_CONDITION_KINDS,
  applyConditionsToChecklist,
  conditionRows,
} from "@agent-runway/core/lib/deal-documents/conditions";
import type { DealCondition, DealConditionKind } from "@agent-runway/core/types/database";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SQL = path.resolve(HERE, "../../supabase/migrations/00205_deal_document_reading.sql");

function cond(kind: DealConditionKind, over: Partial<DealCondition> = {}): DealCondition {
  return {
    id: `id-${kind}`, user_id: "u", deal_file_id: "f", kind, label: kind, benefits: "buyer",
    deadline: null, deadline_text: null, clause_quote: "q", status: "open",
    source_document_id: null, satisfied_by_document_id: null, satisfied_on: null,
    alert_sent_at: null, created_at: "", updated_at: "", ...over,
  } as DealCondition;
}

const buyer = () => checklistFor({ side: "buyer", rural: true, condo: false, newConstruction: false });

describe("applyConditionsToChecklist", () => {
  it("returns items unchanged when no APS has been read", () => {
    const items = buyer();
    expect(applyConditionsToChecklist(items, null)).toBe(items);
  });

  it("replaces the conditions folder with the supporting docs of the conditions", () => {
    const out = applyConditionsToChecklist(buyer(), [cond("inspection"), cond("financing")]);
    const inFolder = out.filter((i) => i.folder === "conditions");
    expect(inFolder.map((i) => i.id).sort()).toEqual(["home_inspection", "mortgage_commitment"]);
    expect(inFolder.every((i) => i.required)).toBe(true);
    expect(out.some((i) => i.id === "water_test" || i.id === "fulfillment_waiver")).toBe(false);
  });

  it("adds nothing for conditions without a supporting doc", () => {
    const out = applyConditionsToChecklist(buyer(), [cond("other"), cond("other", { id: "x", label: "b" })]);
    expect(out.filter((i) => i.folder === "conditions")).toEqual([]);
  });

  it("lists a supporting doc once, even when it sits in another folder", () => {
    const items = checklistFor({ side: "buyer", rural: false, condo: true, newConstruction: false });
    const out = applyConditionsToChecklist(items, [cond("condo_documents"), cond("survey"), cond("survey", { id: "s2" })]);
    expect(out.filter((i) => i.id === "estoppel_certificate")).toHaveLength(1);
    expect(out.filter((i) => i.id === "survey")).toHaveLength(1);
    expect(out.find((i) => i.id === "survey")?.required).toBe(true);
  });
});

describe("conditionRows", () => {
  it("labels deadlines from the date parts and sorts nulls last", () => {
    const rows = conditionRows(
      [cond("financing", { label: "b" }), cond("inspection", { label: "a", deadline: "2026-03-03" })],
      [],
    );
    expect(rows.map((r) => r.deadlineLabel)).toEqual(["Due 3 Mar 2026", "No deadline found"]);
  });

  it("sorts equal deadlines by label", () => {
    const rows = conditionRows([cond("radon", { label: "z" }), cond("water", { label: "a" })], []);
    expect(rows.map((r) => r.condition.label)).toEqual(["a", "z"]);
  });

  it("marks supportingPresent from the doc types on file", () => {
    const rows = conditionRows([cond("inspection"), cond("financing"), cond("other")], ["home_inspection"]);
    const by = Object.fromEntries(rows.map((r) => [r.condition.kind, r]));
    expect(by.inspection.supportingPresent).toBe(true);
    expect(by.financing.supportingPresent).toBe(false);
    expect(by.other.supportingDocType).toBeNull();
  });
});

describe("DEAL_CONDITION_KINDS", () => {
  it("matches the kinds in migration 00205, in order", () => {
    const sql = readFileSync(SQL, "utf8").replace(/--.*$/gm, "");
    const m = /deal_conditions[\s\S]*?kind\s+text\s+NOT NULL CHECK \(kind IN \(([^)]*)\)/.exec(sql);
    const kinds = [...(m?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
    expect(kinds).toHaveLength(13);
    expect([...DEAL_CONDITION_KINDS]).toEqual(kinds);
  });
});
