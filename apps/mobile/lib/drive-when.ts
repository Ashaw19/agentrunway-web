/** "Today, 1:05 to 1:22 p.m.": when a drive was, in the phone's time zone. */
export function driveWhen(startedAt: string, endedAt: string, now: Date, locale: string): string {
  const start = new Date(startedAt);
  const end = new Date(endedAt);
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
  const noon = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).getTime();
  const ago = Math.round((noon(now) - noon(start)) / 86_400_000);
  const day =
    ago === 0 || ago === 1
      ? new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-ago, "day")
      : new Intl.DateTimeFormat(locale, { weekday: "long", month: "short", day: "numeric" }).format(start);
  const words = day.charAt(0).toLocaleUpperCase(locale) + day.slice(1);
  return `${words}, ${time.format(start)} – ${time.format(end)}`;
}
