/**
 * How the email assistant prints a day and an amount in what Andrew reads
 * (the morning list's lines, a receipt question's reasons): "Fri 11 Dec" in
 * Atlantic time and "$1,234.50". Pure.
 */
import { APP_TIME_ZONE } from "@agent-runway/core/lib/local-date";

/** "Fri 11 Dec" in Atlantic time, for a YYYY-MM-DD day or an ISO instant; null when it is neither. */
export function shortDay(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  // A bare day is printed as that day: noon UTC is the same calendar day in Atlantic time.
  const instant = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00.000Z` : value;
  if (!/^\d{4}-\d{2}-\d{2}T/.test(instant)) return null;
  const t = Date.parse(instant);
  if (!Number.isFinite(t)) return null;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: APP_TIME_ZONE, weekday: "short", day: "numeric", month: "short" }).formatToParts(
    new Date(t),
  );
  const get = (type: string) => (parts.find((p) => p.type === type)?.value ?? "").replace(/\./g, "");
  return `${get("weekday")} ${get("day")} ${get("month")}`;
}

/** "$1,234.50". */
export function money(amount: number): string {
  return `$${amount.toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
