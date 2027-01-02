/**
 * "Today, 1:05 to 1:22 p.m.": when a drive was, in the phone's time zone.
 * The words for today and yesterday come from our own strings: the iPhone's
 * JavaScript engine has no Intl.RelativeTimeFormat, and asking for it crashes.
 */
export function driveWhen(startedAt: string, endedAt: string, now: Date, locale: string, words: { today: string; yesterday: string }): string {
  const start = new Date(startedAt);
  const end = new Date(endedAt);
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
  const noon = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).getTime();
  const ago = Math.round((noon(now) - noon(start)) / 86_400_000);
  const date = () => {
    const day = new Intl.DateTimeFormat(locale, { weekday: "long", month: "short", day: "numeric" }).format(start);
    return day.charAt(0).toUpperCase() + day.slice(1);
  };
  const day = ago === 0 ? words.today : ago === 1 ? words.yesterday : date();
  return `${day}, ${time.format(start)} – ${time.format(end)}`;
}
