/**
 * Expected close by QUARTER until a deal is firm.
 *
 * Andrew (2026-12-11): "Until a deal is firm - there's no way to know when
 * it will close. Projecting the quarter makes more sense."
 *
 * Storage is unchanged: `expected_close_date` stays a date, so every engine
 * (forecast per close year, cash runway, stale check) keeps working. Picking
 * a quarter saves the LAST day of that quarter ("closes by end of Q2"). That
 * keeps cash timing conservative, and if a deal goes firm without a real
 * date, the Closing Day prompt asks at the quarter's end, not mid-quarter.
 *
 * Display: a deal that is firm (or closed) shows its exact date; everything
 * before firm shows the quarter ("Q2 2027"), whatever date is stored.
 */

export type Quarter = 1 | 2 | 3 | 4;

export interface QuarterOption {
  /** "2027-Q2": stable value for a select. */
  value: string;
  /** "Q2 2027" */
  label: string;
  /** "Apr to Jun" */
  months: string;
  /** Last day of the quarter, ISO date: what gets saved. */
  date: string;
}

const QUARTER_MONTHS: Record<Quarter, string> = {
  1: "Jan to Mar",
  2: "Apr to Jun",
  3: "Jul to Sep",
  4: "Oct to Dec",
};

const QUARTER_END: Record<Quarter, string> = {
  1: "03-31",
  2: "06-30",
  3: "09-30",
  4: "12-31",
};

/** Stages at which the closing date is known (APS firm). */
export const EXACT_CLOSE_STAGES: ReadonlySet<string> = new Set(["firm", "closed"]);

/** True when a stage shows and takes an exact close date. */
export function closeDateIsExact(stage: string | null | undefined): boolean {
  return stage != null && EXACT_CLOSE_STAGES.has(stage);
}

/** Year and quarter of an ISO date ("2027-05-14" → 2027, Q2). Null if unparseable. */
export function quarterOfISO(iso: string | null | undefined): { year: number; quarter: Quarter } | null {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{2})/.exec(iso);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (!Number.isFinite(year) || month < 1 || month > 12) return null;
  return { year, quarter: (Math.floor((month - 1) / 3) + 1) as Quarter };
}

/** Last day of a quarter as an ISO date: (2027, 2) → "2027-06-30". */
export function quarterEndISO(year: number, quarter: Quarter): string {
  return `${year}-${QUARTER_END[quarter]}`;
}

/** "Q2 2027" for any date in that quarter; null for no or bad date. */
export function quarterLabel(iso: string | null | undefined): string | null {
  const q = quarterOfISO(iso);
  return q ? `Q${q.quarter} ${q.year}` : null;
}

/** The select value ("2027-Q2") for a stored date, or "" when there is none. */
export function quarterValueOf(iso: string | null | undefined): string {
  const q = quarterOfISO(iso);
  return q ? `${q.year}-Q${q.quarter}` : "";
}

/** "2027-Q2" → "2027-06-30"; "" or junk → null. */
export function quarterValueToDate(value: string): string | null {
  const m = /^(\d{4})-Q([1-4])$/.exec(value);
  if (!m) return null;
  return quarterEndISO(Number(m[1]), Number(m[2]) as Quarter);
}

/**
 * Quarters to choose from: the current quarter and the next `count - 1`.
 * `todayISO` is the Atlantic calendar day (atlanticISODate / localISODate).
 * A stored date outside that window (a past quarter, or far ahead) is added
 * at its place so editing never silently drops it.
 */
export function quarterOptions(
  todayISO: string,
  count = 8,
  includeISO?: string | null,
): QuarterOption[] {
  const start = quarterOfISO(todayISO) ?? { year: new Date().getFullYear(), quarter: 1 as Quarter };
  const out: QuarterOption[] = [];
  let { year, quarter } = start;
  for (let i = 0; i < count; i++) {
    out.push(option(year, quarter));
    if (quarter === 4) {
      quarter = 1;
      year += 1;
    } else {
      quarter = (quarter + 1) as Quarter;
    }
  }
  const extra = quarterOfISO(includeISO);
  if (extra && !out.some((o) => o.value === `${extra.year}-Q${extra.quarter}`)) {
    out.push(option(extra.year, extra.quarter));
    out.sort((a, b) => a.value.localeCompare(b.value));
  }
  return out;
}

function option(year: number, quarter: Quarter): QuarterOption {
  return {
    value: `${year}-Q${quarter}`,
    label: `Q${quarter} ${year}`,
    months: QUARTER_MONTHS[quarter],
    date: quarterEndISO(year, quarter),
  };
}

/**
 * How an expected close reads: the exact date once firm (formatted by the
 * caller's own date formatter), the quarter before that.
 */
export function expectedCloseText(
  iso: string | null | undefined,
  stage: string | null | undefined,
  formatExact: (iso: string) => string,
): string | null {
  if (!iso) return null;
  if (closeDateIsExact(stage)) return formatExact(iso);
  return quarterLabel(iso) ?? formatExact(iso);
}

/**
 * What Claude (in-app tools and the Connector) may send for an expected
 * close: an ISO date, or a quarter ("Q2 2027", "2027-Q2", "q2 2027").
 * A quarter becomes its last day. Anything else returns null.
 */
export function normalizeExpectedClose(input: string | null | undefined): string | null {
  if (input == null) return null;
  const s = input.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  let m = /^q([1-4])\s*[-/ ]?\s*(\d{4})$/i.exec(s);
  if (m) return quarterEndISO(Number(m[2]), Number(m[1]) as Quarter);
  m = /^(\d{4})\s*[-/ ]?\s*q([1-4])$/i.exec(s);
  if (m) return quarterEndISO(Number(m[1]), Number(m[2]) as Quarter);
  return null;
}
