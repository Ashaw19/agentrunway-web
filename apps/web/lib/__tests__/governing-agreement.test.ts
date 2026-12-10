/**
 * The governing agreement on a deal file: the latest co-signed Agreement of
 * Purchase and Sale, and the co-signed amendments dated on or after it.
 * Made-up data only.
 */
import { describe, expect, it } from "vitest";
import {
  eligibleAmendments,
  governingAgreement,
  type AgreementCandidate,
} from "../deals/governing-agreement";

function aps(id: string, over: Partial<AgreementCandidate> = {}): AgreementCandidate {
  return {
    documentId: id,
    type: "aps",
    coSigned: true,
    acceptanceDate: "2026-02-11",
    docDate: "2026-02-11",
    receivedAt: "2026-02-11T15:00:00.000Z",
    ...over,
  };
}

function amendment(id: string, over: Partial<AgreementCandidate> = {}): AgreementCandidate {
  return aps(id, { type: "amendment", ...over });
}

const ids = (c: AgreementCandidate[]) => c.map((x) => x.documentId);

describe("governingAgreement", () => {
  it("picks the later co-signed APS over an earlier one, whatever the order", () => {
    const a = aps("a", { acceptanceDate: "2026-02-11" });
    const b = aps("b", { acceptanceDate: "2026-02-18", receivedAt: "2026-02-10T00:00:00.000Z" });
    expect(governingAgreement([a, b])?.documentId).toBe("b");
    expect(governingAgreement([b, a])?.documentId).toBe("b");
  });

  it("ignores a later APS that isn't co-signed", () => {
    const signed = aps("signed", { acceptanceDate: "2026-02-11" });
    const draft = aps("draft", {
      coSigned: false,
      acceptanceDate: "2026-02-20",
      docDate: "2026-02-20",
      receivedAt: "2026-02-21T00:00:00.000Z",
    });
    expect(governingAgreement([signed, draft])?.documentId).toBe("signed");
  });

  it("is null when no APS is co-signed", () => {
    expect(governingAgreement([aps("a", { coSigned: false }), aps("b", { coSigned: false })])).toBeNull();
    expect(governingAgreement([])).toBeNull();
  });

  it("never picks an amendment, an offer or another type", () => {
    expect(
      governingAgreement([amendment("m"), aps("o", { type: "offer" }), aps("l", { type: "listing_agreement" })]),
    ).toBeNull();
  });

  it("ranks an undated agreement below a dated one", () => {
    const undated = aps("undated", { acceptanceDate: null, docDate: "2026-03-01", receivedAt: "2026-03-02T00:00:00.000Z" });
    const dated = aps("dated", { acceptanceDate: "2026-02-11" });
    expect(governingAgreement([undated, dated])?.documentId).toBe("dated");
    expect(governingAgreement([dated, undated])?.documentId).toBe("dated");
  });

  it("breaks an acceptance-date tie by docDate, then by receivedAt", () => {
    const early = aps("early", { docDate: "2026-02-11", receivedAt: "2026-02-20T00:00:00.000Z" });
    const late = aps("late", { docDate: "2026-02-12", receivedAt: "2026-02-12T00:00:00.000Z" });
    expect(governingAgreement([late, early])?.documentId).toBe("late");
    expect(governingAgreement([early, late])?.documentId).toBe("late");

    const first = aps("first", { receivedAt: "2026-02-11T15:00:00.000Z" });
    const second = aps("second", { receivedAt: "2026-02-11T16:00:00.000Z" });
    expect(governingAgreement([second, first])?.documentId).toBe("second");
    expect(governingAgreement([first, second])?.documentId).toBe("second");

    const noDocDate = aps("noDocDate", { docDate: null, receivedAt: "2026-02-25T00:00:00.000Z" });
    expect(governingAgreement([noDocDate, early])?.documentId).toBe("early");
  });

  it("breaks a full tie by documentId, whatever the input order", () => {
    const x = aps("doc-a");
    const y = aps("doc-b");
    const z = aps("doc-c");
    expect(governingAgreement([x, y, z])?.documentId).toBe("doc-c");
    expect(governingAgreement([z, y, x])?.documentId).toBe("doc-c");
    expect(governingAgreement([y, z, x])?.documentId).toBe("doc-c");
  });

  it("compares receivedAt as times, not as text", () => {
    const utc = aps("utc", { receivedAt: "2026-02-11T15:00:00.000Z" });
    const offset = aps("offset", { receivedAt: "2026-02-11T12:30:00-04:00" });
    expect(governingAgreement([offset, utc])?.documentId).toBe("offset");
    expect(governingAgreement([utc, offset])?.documentId).toBe("offset");
  });
});

describe("eligibleAmendments", () => {
  const governing = aps("g", { acceptanceDate: "2026-02-11", docDate: "2026-02-12" });

  it("keeps co-signed amendments dated on or after the acceptance date, oldest first", () => {
    const later = amendment("later", { acceptanceDate: "2026-02-20", docDate: "2026-02-20" });
    const sameDay = amendment("sameDay", { acceptanceDate: null, docDate: "2026-02-11" });
    const docDated = amendment("docDated", { acceptanceDate: null, docDate: "2026-02-15" });
    expect(ids(eligibleAmendments([later, governing, docDated, sameDay], governing))).toEqual([
      "sameDay",
      "docDated",
      "later",
    ]);
  });

  it("orders amendments of the same date by receivedAt", () => {
    const second = amendment("second", { acceptanceDate: "2026-02-20", receivedAt: "2026-02-20T18:00:00.000Z" });
    const first = amendment("first", { acceptanceDate: "2026-02-20", receivedAt: "2026-02-20T12:00:00.000Z" });
    expect(ids(eligibleAmendments([second, first], governing))).toEqual(["first", "second"]);
  });

  it("excludes unsigned, earlier-dated and undated amendments", () => {
    const unsigned = amendment("unsigned", { coSigned: false, acceptanceDate: "2026-02-20" });
    const earlier = amendment("earlier", { acceptanceDate: "2026-02-10", docDate: "2026-02-10" });
    const undated = amendment("undated", { acceptanceDate: null, docDate: null });
    const ok = amendment("ok", { acceptanceDate: "2026-02-20" });
    expect(ids(eligibleAmendments([unsigned, earlier, undated, ok], governing))).toEqual(["ok"]);
  });

  it("uses the amendment's acceptance date before its docDate", () => {
    const m = amendment("m", { acceptanceDate: "2026-02-10", docDate: "2026-02-20" });
    expect(eligibleAmendments([m], governing)).toEqual([]);
  });

  it("compares with the governing docDate when it has no acceptance date", () => {
    const g = aps("g", { acceptanceDate: null, docDate: "2026-02-15" });
    const before = amendment("before", { acceptanceDate: "2026-02-14" });
    const on = amendment("on", { acceptanceDate: "2026-02-15" });
    expect(ids(eligibleAmendments([before, on], g))).toEqual(["on"]);
  });

  it("is empty with no governing agreement, or one with no date at all", () => {
    const m = amendment("m", { acceptanceDate: "2026-02-20" });
    expect(eligibleAmendments([m], null)).toEqual([]);
    expect(eligibleAmendments([m], aps("g", { acceptanceDate: null, docDate: null }))).toEqual([]);
  });

  it("ignores documents that aren't amendments", () => {
    expect(eligibleAmendments([aps("other", { acceptanceDate: "2026-02-20" })], governing)).toEqual([]);
  });
});
