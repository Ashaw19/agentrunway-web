/**
 * When a listing goes on the market (listing_appointments.go_live_date,
 * 00221). Andrew, 2026-12-22: "I'm getting the listing. We just don't know
 * when it's going live." While the status is "scheduled" the date is an
 * expected one, a month saved as its last day; once "active" it is the day
 * the home went live.
 *
 * Pure: no database and no clock. Relative imports only.
 */

interface GoLiveFields {
  status:        string;
  go_live_date?: string | null;
}

const isoDay = (v: string | null | undefined): string | null => {
  const s = v?.slice(0, 10);
  return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};

/** The appointment is done and the home is expected on the market today or later: nothing to chase yet. */
export function isComingSoon(l: GoLiveFields, today: string): boolean {
  const live = isoDay(l.go_live_date);
  return l.status === "scheduled" && !!live && live >= today;
}

/** The expected day has passed and the listing still isn't active: that day, else null. */
export function missedGoLive(l: GoLiveFields, today: string): string | null {
  const live = isoDay(l.go_live_date);
  return l.status === "scheduled" && live && live < today ? live : null;
}

/**
 * The date to save with a new status. Marked active with no date, or with an
 * expected date still ahead, the home went live today. Otherwise unchanged.
 */
export function goLiveDateFor(status: string, goLiveDate: string | null | undefined, today: string): string | null {
  const live = isoDay(goLiveDate);
  return status === "active" && (!live || live > today) ? today : live;
}
