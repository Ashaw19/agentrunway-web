import { describe, expect, it } from "vitest";
import {
  DEAL_FOLDERS,
  DOC_TYPES,
  OTHER_DOC_TYPE,
  checklistFor,
  checklistStatus,
  docTypeLabel,
  sideFromDeal,
} from "../deal-documents/checklist";

const base = { rural: false, condo: false, newConstruction: false };
const ids = (o: Parameters<typeof checklistFor>[0]) =>
  checklistFor(o).map((d) => d.id);

describe("checklistFor", () => {
  it("listing side", () => {
    const r = ids({ side: "listing", ...base });
    expect(r).toEqual(
      expect.arrayContaining(["listing_agreement", "rpds", "aps", "commission_statement"]),
    );
    for (const x of ["buyer_agency_agreement", "water_test", "estoppel_certificate"]) {
      expect(r).not.toContain(x);
    }
  });
  it("buyer side", () => {
    const r = ids({ side: "buyer", ...base });
    expect(r).toEqual(expect.arrayContaining(["buyer_agency_agreement", "home_inspection"]));
    expect(r).not.toContain("listing_agreement");
    expect(r).not.toContain("rpds");
  });
  it("both side", () => {
    const r = ids({ side: "both", ...base });
    expect(r).toContain("listing_agreement");
    expect(r).toContain("buyer_agency_agreement");
  });
  it("rural adds exactly the rural docs", () => {
    const add = ids({ side: "both", ...base, rural: true }).filter(
      (i) => !ids({ side: "both", ...base }).includes(i),
    );
    expect(add.sort()).toEqual(
      ["well_record", "oil_tank", "water_test", "septic_inspection", "wett", "radon"].sort(),
    );
  });
  it("condo adds exactly the condo docs", () => {
    const add = ids({ side: "both", ...base, condo: true }).filter(
      (i) => !ids({ side: "both", ...base }).includes(i),
    );
    expect(add.sort()).toEqual(
      ["estoppel_certificate", "condo_declaration_bylaws", "condo_financials"].sort(),
    );
  });
  it("new construction adds builder docs", () => {
    const add = ids({ side: "buyer", ...base, newConstruction: true }).filter(
      (i) => !ids({ side: "buyer", ...base }).includes(i),
    );
    expect(add.sort()).toEqual(["builder_agreement", "new_home_warranty"]);
  });
});

describe("DOC_TYPES", () => {
  it("has unique ids and valid folders", () => {
    const all = DOC_TYPES.map((d) => d.id);
    expect(new Set(all).size).toBe(all.length);
    const folders = DEAL_FOLDERS.map((f) => f.id);
    for (const d of DOC_TYPES) expect(folders).toContain(d.folder);
    expect(DEAL_FOLDERS.map((f) => f.label)).toEqual([
      "Client and agency", "Property", "Offers", "Conditions", "Money", "Closing", "Showings and feedback",
    ]);
  });
  it("has no em dashes in labels", () => {
    for (const d of DOC_TYPES) expect(d.label).not.toContain("—");
  });
});

describe("checklistStatus", () => {
  it("marks status and orders by folder then DOC_TYPES", () => {
    const items = checklistFor({ side: "both", ...base });
    const s = checklistStatus(items, ["aps"], ["rpds"]);
    expect(s.find((x) => x.item.id === "aps")?.status).toBe("present");
    expect(s.find((x) => x.item.id === "rpds")?.status).toBe("not_needed");
    expect(s.find((x) => x.item.id === "offer")?.status).toBe("missing");
    const fo = DEAL_FOLDERS.map((f) => f.id);
    const expected = [...items].sort(
      (a, b) =>
        fo.indexOf(a.folder) - fo.indexOf(b.folder) ||
        DOC_TYPES.indexOf(a) - DOC_TYPES.indexOf(b),
    );
    expect(s.map((x) => x.item.id)).toEqual(expected.map((d) => d.id));
  });
});

describe("helpers", () => {
  it("sideFromDeal", () => {
    expect(sideFromDeal("seller")).toBe("listing");
    expect(sideFromDeal("buyer")).toBe("buyer");
    expect(sideFromDeal("both")).toBe("both");
  });
  it("docTypeLabel", () => {
    expect(OTHER_DOC_TYPE).toBe("other");
    expect(docTypeLabel("aps")).toBe("Agreement of Purchase and Sale");
    expect(docTypeLabel("other")).toBe("Other");
    expect(docTypeLabel("zzz")).toBe("zzz");
  });
});
