"use client";

/**
 * "Add realtors from a list": paste a list or choose a spreadsheet saved as
 * CSV, see who will be added and who is skipped, then save. Anyone already in
 * People I work with is skipped and never changed.
 */

import { useMemo, useRef, useState } from "react";
import { FileUp, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ActionResult } from "@/lib/actions/deal-file-actions";
import type { RealtorImportResult } from "@/lib/actions/work-contact-actions";
import { parseRealtorList, planRealtorImport, type RealtorRow, MAX_IMPORT_ROWS } from "@/lib/realtor-import";

export type ImportRealtorsFn = (
  rows: (RealtorRow & { line: number })[],
  options: { onMyTeam?: boolean; trusted?: boolean },
) => Promise<ActionResult<RealtorImportResult>>;

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const PREVIEW_ROWS = 50;

export function RealtorImportDialog({
  existing,
  importRealtors,
  onClose,
  onImported,
}: {
  /** People already saved, so the preview can say who is skipped. */
  existing: { name: string; email: string | null }[];
  importRealtors: ImportRealtorsFn;
  onClose: () => void;
  onImported: () => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [onMyTeam, setOnMyTeam] = useState(false);
  const [trusted, setTrusted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<RealtorImportResult | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const parsed = useMemo(() => (text.trim() ? parseRealtorList(text) : null), [text]);
  const plan = useMemo(() => (parsed ? planRealtorImport(parsed.rows, existing) : null), [parsed, existing]);
  const skipped = useMemo(
    () => (parsed && plan ? [...parsed.skipped, ...plan.skipped].sort((a, b) => a.line - b.line) : []),
    [parsed, plan],
  );

  async function chooseFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    if (file.size > MAX_FILE_BYTES) {
      setError("That file is too big. Save the sheet as CSV with just the realtors' rows.");
      return;
    }
    if (/\.(xlsx|xls|numbers)$/i.test(file.name)) {
      setError("Save the spreadsheet as CSV first (File, Export or Save As, then CSV), or copy the rows and paste them here.");
      return;
    }
    setText(await file.text());
  }

  async function save() {
    if (!plan || plan.add.length === 0) return;
    setBusy(true);
    setError(null);
    const res = await importRealtors(plan.add, { onMyTeam, trusted });
    if (!res.ok) {
      setError(res.error);
      setBusy(false);
      return;
    }
    await onImported();
    // The server only saw the rows to add, so its skips are new ones (saved meanwhile).
    setDone({ added: res.added, skipped: [...skipped, ...res.skipped].sort((a, b) => a.line - b.line) });
    setBusy(false);
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl" data-testid="realtor-import-dialog">
        <DialogHeader>
          <DialogTitle>Add realtors from a list</DialogTitle>
          <DialogDescription>
            Paste rows from a spreadsheet or choose a CSV file. Columns can be name (or first and last name),
            brokerage, email, cell, office phone and website, in any order. One name per line works too.
          </DialogDescription>
        </DialogHeader>

        {error && (
          <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
        )}

        {done ? (
          <div className="space-y-3" data-testid="realtor-import-done">
            <p className="text-sm text-foreground">
              Added {done.added} {done.added === 1 ? "realtor" : "realtors"}.
              {done.skipped.length > 0 ? ` Skipped ${done.skipped.length}.` : ""}
            </p>
            {done.skipped.length > 0 && <SkippedList skipped={done.skipped} />}
            <DialogFooter>
              <Button size="sm" onClick={onClose}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <>
            <div className="space-y-2">
              <textarea
                aria-label="Realtor list"
                className="min-h-36 w-full rounded-md border border-input bg-background px-2 py-1.5 font-mono text-xs text-foreground"
                placeholder={"Name, Brokerage, Email, Cell\nPat Example, Example Realty, pat@example.ca, 506-555-0100"}
                value={text}
                disabled={busy}
                onChange={(e) => setText(e.target.value)}
              />
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileRef}
                  type="file"
                  accept=".csv,.tsv,.txt,text/csv,text/plain"
                  className="hidden"
                  onChange={(e) => {
                    void chooseFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
                <Button size="sm" variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
                  <FileUp className="mr-1.5 h-3.5 w-3.5" aria-hidden /> Choose a CSV file
                </Button>
                {text && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setText("")}>Clear</Button>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <input type="checkbox" className="h-4 w-4" checked={onMyTeam} disabled={busy} onChange={(e) => setOnMyTeam(e.target.checked)} />
                They are all on my team
              </label>
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <input type="checkbox" className="h-4 w-4" checked={trusted} disabled={busy} onChange={(e) => setTrusted(e.target.checked)} />
                Let their emails update closing dates
              </label>
              {!trusted && (
                <p className="text-xs text-muted-foreground">
                  Left off, a closing date they email about stays a note for you. You can turn it on for one person on their profile.
                </p>
              )}
            </div>

            {parsed && plan && (
              <section aria-label="Preview" className="space-y-2" data-testid="realtor-import-preview">
                <p className="text-sm text-foreground">
                  {plan.add.length === 0
                    ? "No one new to add."
                    : `${plan.add.length} ${plan.add.length === 1 ? "realtor" : "realtors"} to add.`}
                  {skipped.length > 0 ? ` ${skipped.length} skipped.` : ""}
                  {parsed.truncated ? ` Only the first ${MAX_IMPORT_ROWS} rows are read.` : ""}
                </p>
                {plan.add.length > 0 && (
                  <div className="overflow-x-auto rounded-md border border-border">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-muted/50 text-muted-foreground">
                        <tr>
                          <th className="px-2 py-1.5 font-medium">Name</th>
                          <th className="px-2 py-1.5 font-medium">Brokerage</th>
                          <th className="px-2 py-1.5 font-medium">Email</th>
                          <th className="px-2 py-1.5 font-medium">Cell</th>
                          <th className="px-2 py-1.5 font-medium">Office</th>
                        </tr>
                      </thead>
                      <tbody>
                        {plan.add.slice(0, PREVIEW_ROWS).map((r) => (
                          <tr key={r.line} className="border-t border-border align-top">
                            <td className="px-2 py-1.5 text-foreground">
                              {r.name}
                              {r.note && <span className="block text-[11px] text-amber-700">{r.note}</span>}
                            </td>
                            <td className="px-2 py-1.5">{r.brokerage ?? ""}</td>
                            <td className="break-all px-2 py-1.5">{r.email ?? ""}</td>
                            <td className="whitespace-nowrap px-2 py-1.5">{r.cell ?? ""}</td>
                            <td className="whitespace-nowrap px-2 py-1.5">{r.officePhone ?? ""}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {plan.add.length > PREVIEW_ROWS && (
                      <p className="border-t border-border px-2 py-1.5 text-xs text-muted-foreground">
                        And {plan.add.length - PREVIEW_ROWS} more.
                      </p>
                    )}
                  </div>
                )}
                {skipped.length > 0 && <SkippedList skipped={skipped} />}
              </section>
            )}

            <DialogFooter>
              <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
              <Button size="sm" disabled={busy || !plan || plan.add.length === 0} onClick={save}>
                {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
                {plan && plan.add.length > 0 ? `Add ${plan.add.length}` : "Add"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function SkippedList({ skipped }: { skipped: { line: number; name: string; reason: string }[] }) {
  return (
    <details className="rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">
      <summary className="cursor-pointer">Skipped rows</summary>
      <ul className="mt-1.5 space-y-0.5">
        {skipped.slice(0, 200).map((s, i) => (
          <li key={`${s.line}-${i}`}>
            Line {s.line}{s.name ? `, ${s.name}` : ""}: {s.reason}
          </li>
        ))}
      </ul>
    </details>
  );
}
