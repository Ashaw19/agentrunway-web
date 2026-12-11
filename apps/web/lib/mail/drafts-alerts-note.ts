type DraftsAlertsCounts = { drafts: number; alerts: number; cleared: number; errors: number };

/** The heartbeat note piece for the drafts and alerts step; null means the step threw. */
export function draftsAlertsNote(
  r: DraftsAlertsCounts | null,
): string {
  if (!r) return ", drafts and alerts failed";
  return (
    `, ${r.drafts} drafts, ${r.alerts} alerts` +
    (r.cleared > 0 ? `, ${r.cleared} cleared` : "") +
    (r.errors > 0 ? `, ${r.errors} draft/alert errors` : "")
  );
}

/**
 * The step had errors and got nothing done (no draft, alert or clear): the
 * heartbeat turns "error", as when documents all failed to read. A thrown
 * step (null) only goes in the note.
 */
export function draftsAlertsAllFailed(r: DraftsAlertsCounts | null): boolean {
  return !!r && r.errors > 0 && r.drafts === 0 && r.alerts === 0 && r.cleared === 0;
}
