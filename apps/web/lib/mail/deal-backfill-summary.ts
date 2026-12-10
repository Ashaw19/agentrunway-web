/**
 * The line the deal documents sheet shows after "Find documents in my email".
 * Pure, so the browser can import it.
 */

export interface DealBackfillSummary {
  found: number;
  processed: number;
  filed: number;
  duplicates: number;
  peopleCreated: number;
  peopleLinked: number;
  flags: number;
  otherDeal: number;
  skipped: number;
  partial: boolean;
  /** Emails the model couldn't read this run (they stay in the queue and are retried). */
  errors?: number;
  /** The deal's address has no leading street number, so nothing was searched. */
  noStreetNumber?: boolean;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function dealBackfillLine(s: DealBackfillSummary): string {
  if (s.noStreetNumber) return "This deal's address needs a street number to search your email.";
  if (s.found === 0) return "No emails about this address turned up.";
  const parts = [`Found ${plural(s.found, "email", "emails")}.`];
  if (s.filed > 0) {
    parts.push(
      `Filed ${plural(s.filed, "document", "documents")}${s.duplicates > 0 ? ` (${s.duplicates} already on file)` : ""}.`,
    );
  } else if (s.duplicates > 0) {
    parts.push(`No new documents (${s.duplicates} already on file).`);
  } else {
    parts.push("No new documents.");
  }
  if (s.peopleLinked > 0) parts.push(`Added ${plural(s.peopleLinked, "person", "people")}.`);
  if (s.flags > 0) {
    parts.push(`${plural(s.flags, "thing needs", "things need")} your eye on the Assistant page.`);
  }
  if (s.errors && s.errors > 0) {
    parts.push(`${plural(s.errors, "email", "emails")} couldn't be read. Try again in a few minutes.`);
  }
  if (s.partial) parts.push("There is more to read. Run it again to carry on.");
  return parts.join(" ");
}
