/** The heartbeat note piece for the drafts and alerts step; null means the step threw. */
export function draftsAlertsNote(
  r: { drafts: number; alerts: number; cleared: number; errors: number } | null,
): string {
  if (!r) return ", drafts and alerts failed";
  return (
    `, ${r.drafts} drafts, ${r.alerts} alerts` +
    (r.cleared > 0 ? `, ${r.cleared} cleared` : "") +
    (r.errors > 0 ? `, ${r.errors} draft/alert errors` : "")
  );
}
