import { describe, expect, it } from "vitest";
import { MAX_IMPORT_ROWS, cleanRealtorRow, parseRealtorList, planRealtorImport } from "@/lib/realtor-import";
import { dealRoleLabel, likelyOtherAgentSide, workContactRoleLabel, WORK_CONTACT_ROLES } from "@agent-runway/core/lib/work-contacts";

describe("parseRealtorList", () => {
  it("reads a CSV with column names in any order, first and last name joined", () => {
    const csv = [
      "Email,First Name,Last Name,Brokerage,Cell,Office Phone,Website",
      "pat@example.test,Pat,Example,Sample Realty,506-555-0101,506-555-0199,www.example.test.ca",
    ].join("\n");
    const out = parseRealtorList(csv);
    expect(out.hadHeader).toBe(true);
    expect(out.skipped).toEqual([]);
    expect(out.rows).toEqual([
      {
        name: "Pat Example",
        brokerage: "Sample Realty",
        email: "pat@example.test",
        cell: "506-555-0101",
        officePhone: "506-555-0199",
        website: "www.example.test.ca",
        line: 2,
        note: null,
      },
    ]);
  });

  it("reads a tab-separated paste from a spreadsheet", () => {
    const out = parseRealtorList("Name\tCompany\tPhone\nLee Sample\tTest Brokerage\t(506) 555-0102\n");
    expect(out.rows.map((r) => [r.name, r.brokerage, r.cell])).toEqual([["Lee Sample", "Test Brokerage", "(506) 555-0102"]]);
  });

  it("reads one name per line", () => {
    const out = parseRealtorList("Pat Example\nLee Sample\n\n");
    expect(out.hadHeader).toBe(false);
    expect(out.rows.map((r) => r.name)).toEqual(["Pat Example", "Lee Sample"]);
  });

  it("finds email, website and phones by shape when there are no column names", () => {
    const out = parseRealtorList("506-555-0101, Pat Example, pat@example.test, Sample Realty, https://example.test, 506-555-0199");
    expect(out.rows[0]).toMatchObject({
      name: "Pat Example",
      brokerage: "Sample Realty",
      email: "pat@example.test",
      cell: "506-555-0101",
      officePhone: "506-555-0199",
      website: "https://example.test",
    });
  });

  it("does not take a name with a full stop for a website", () => {
    const out = parseRealtorList("J.Smith, Sample Realty");
    expect(out.rows[0]).toMatchObject({ name: "J.Smith", brokerage: "Sample Realty", website: null });
  });

  it("keeps quoted commas and line breaks inside one cell, and strips a byte order mark", () => {
    const out = parseRealtorList('﻿Name,Brokerage\n"Example, Pat","Sample\nRealty"\nLee Sample,Test\n');
    expect(out.rows.map((r) => [r.name, r.brokerage, r.line])).toEqual([
      ["Example, Pat", "Sample Realty", 2],
      ["Lee Sample", "Test", 4],
    ]);
  });

  it("skips rows with no name and rows listed twice, saying why", () => {
    const csv = "Name,Email\n,nobody@example.test\nPat Example,pat@example.test\npat example,other@example.test\nLee,PAT@example.test\n";
    const out = parseRealtorList(csv);
    expect(out.rows.map((r) => r.name)).toEqual(["Pat Example"]);
    expect(out.skipped).toEqual([
      { line: 2, name: "nobody@example.test", reason: "No name" },
      { line: 4, name: "pat example", reason: "Listed twice" },
      { line: 5, name: "Lee", reason: "Listed twice" },
    ]);
  });

  it("keeps the person but leaves out an email that is not an address", () => {
    const out = parseRealtorList("Name,Email\nPat Example,not-an-email\n");
    expect(out.rows[0]).toMatchObject({ name: "Pat Example", email: null });
    expect(out.rows[0].note).toMatch(/Email left out/);
  });

  it("stops at the row limit and says so", () => {
    const lines = Array.from({ length: MAX_IMPORT_ROWS + 5 }, (_, i) => `Agent ${i}`);
    const out = parseRealtorList(lines.join("\n"));
    expect(out.rows).toHaveLength(MAX_IMPORT_ROWS);
    expect(out.truncated).toBe(true);
  });

  it("returns nothing for an empty paste", () => {
    expect(parseRealtorList("  \n\n")).toEqual({ rows: [], skipped: [], hadHeader: false, truncated: false });
  });
});

describe("cleanRealtorRow", () => {
  it("trims, lower-cases the email and cuts long text", () => {
    const out = cleanRealtorRow({ name: "  Pat   Example ", email: " PAT@Example.TEST ", brokerage: "x".repeat(300) });
    expect(out?.row.name).toBe("Pat Example");
    expect(out?.row.email).toBe("pat@example.test");
    expect(out?.row.brokerage).toHaveLength(200);
  });
  it("is null with no name", () => {
    expect(cleanRealtorRow({ name: "   ", email: "pat@example.test" })).toBeNull();
  });
});

describe("planRealtorImport", () => {
  const row = (name: string, email: string | null, line: number) =>
    ({ name, email, brokerage: null, cell: null, officePhone: null, website: null, line });

  it("skips anyone already saved by email or by name, and never changes them", () => {
    const out = planRealtorImport(
      [row("Pat Example", "pat@example.test", 2), row("Lee  Sample", null, 3), row("New Person", "new@example.test", 4)],
      [{ name: "Someone Else", email: "PAT@example.test" }, { name: "lee sample", email: null }],
    );
    expect(out.add.map((r) => r.name)).toEqual(["New Person"]);
    expect(out.skipped).toEqual([
      { line: 2, name: "Pat Example", reason: "Already saved" },
      { line: 3, name: "Lee  Sample", reason: "Already saved" },
    ]);
  });
});

describe("realtor labels", () => {
  it("shows the agent role as Realtor, first in the list", () => {
    expect(workContactRoleLabel("co_op_agent")).toBe("Realtor");
    expect(WORK_CONTACT_ROLES[0]).toEqual({ id: "co_op_agent", label: "Realtor" });
  });
  it("names a realtor's side on a deal, and other roles by their role", () => {
    expect(dealRoleLabel("co_op_agent", "listing")).toBe("Listing agent");
    expect(dealRoleLabel("co_op_agent", "buyer")).toBe("Buyer's agent");
    expect(dealRoleLabel("co_op_agent", null)).toBe("Realtor");
    expect(dealRoleLabel("lawyer", "listing")).toBe("Lawyer");
  });
  it("guesses the other realtor's side from Andrew's side", () => {
    expect(likelyOtherAgentSide("buyer")).toBe("listing");
    expect(likelyOtherAgentSide("seller")).toBe("buyer");
    expect(likelyOtherAgentSide("both")).toBeNull();
  });
});
