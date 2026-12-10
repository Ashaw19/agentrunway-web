/**
 * The governing agreement on a deal file. Pure.
 *
 * Only the latest co-signed Agreement of Purchase and Sale governs a deal's
 * conditions. An APS that isn't co-signed is a draft, an offer or a
 * counter-offer: it never governs. An amendment counts only when it is
 * co-signed and dated on or after the governing agreement.
 *
 * The read queue and the deal file view both call these, so they always agree.
 */

/** One read document on a deal file, as the governing choice sees it. */
export type AgreementCandidate = {
  documentId: string;
  /** The effective type: the one Andrew set, else the one read. */
  type: string;
  coSigned: boolean;
  acceptanceDate: string | null;
  docDate: string | null;
  /** When the document arrived (timestamptz). */
  receivedAt: string;
};

/** -1, 0 or 1 for two YYYY-MM-DD dates, a null date ranking lowest. */
function compareDates(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

/** -1, 0 or 1 for two timestamps, compared as times (offsets differ). */
function compareTimes(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return a === b ? 0 : a < b ? -1 : 1;
  return ta === tb ? 0 : ta < tb ? -1 : 1;
}

/**
 * Acceptance date, then docDate, then receivedAt; a missing date ranks
 * lowest. A full tie goes by documentId, so the input order never decides.
 */
export function compareAgreements(a: AgreementCandidate, b: AgreementCandidate): number {
  return (
    compareDates(a.acceptanceDate, b.acceptanceDate) ||
    compareDates(a.docDate, b.docDate) ||
    compareTimes(a.receivedAt, b.receivedAt) ||
    (a.documentId === b.documentId ? 0 : a.documentId < b.documentId ? -1 : 1)
  );
}

/**
 * The co-signed APS with the latest acceptance date (an undated one ranks
 * below any dated one); ties go to the later docDate, then the later
 * receivedAt, then the greater documentId. Null when no APS on the file is
 * co-signed.
 */
export function governingAgreement(c: AgreementCandidate[]): AgreementCandidate | null {
  let best: AgreementCandidate | null = null;
  for (const x of c) {
    if (x.type !== "aps" || !x.coSigned) continue;
    if (best === null || compareAgreements(x, best) > 0) best = x;
  }
  return best;
}

/**
 * The co-signed amendments dated (acceptance date, else docDate) on or after
 * the governing agreement's acceptance date (else its docDate), oldest
 * first, ties by receivedAt. An undated amendment is left out. With no
 * governing agreement, or one with no date at all, there is nothing to
 * compare with, so none count: a deadline left unmoved alerts early, which
 * is safer than one moved by an amendment to an older agreement.
 */
export function eligibleAmendments(
  c: AgreementCandidate[],
  governing: AgreementCandidate | null,
): AgreementCandidate[] {
  const from = governing ? (governing.acceptanceDate ?? governing.docDate) : null;
  if (from === null) return [];
  const dated = (x: AgreementCandidate) => x.acceptanceDate ?? x.docDate;
  return c
    .filter((x) => {
      const d = dated(x);
      return x.type === "amendment" && x.coSigned && d !== null && d >= from;
    })
    .sort((a, b) => compareDates(dated(a), dated(b)) || compareTimes(a.receivedAt, b.receivedAt));
}
