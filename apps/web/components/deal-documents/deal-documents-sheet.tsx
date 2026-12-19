"use client";

/**
 * The documents panel for one deal (a pipeline deal or a transaction): the New
 * Brunswick checklist by folder, what is on file, upload, retype, move.
 *
 * Nothing here deletes a document. Uploads go from the browser straight to
 * storage (the server only hands out the path and records the row), so a
 * scanned offer larger than a request body limit still works.
 *
 * `api` is a seam for local previews with made-up data. Production callers
 * leave it out and get the real server actions.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { FileText, Loader2, Mail, UploadCloud } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { createClient } from "@/lib/supabase/client";
import { APP_TIME_ZONE } from "@agent-runway/core/lib/local-date";
import type { DealRef } from "@agent-runway/core/lib/deal-documents/deal-files";
import {
  DEAL_FOLDERS,
  DOC_TYPES,
  OTHER_DOC_TYPE,
  docTypeLabel,
} from "@agent-runway/core/lib/deal-documents/checklist";
import type { DealDocument } from "@agent-runway/core/types/database";
import { DealPeopleSection, type DealPeopleApi } from "./deal-people-section";
import {
  addDealParty,
  listWorkContacts,
  removeDealParty,
  saveWorkContact,
  updateDealPartySide,
} from "@/lib/actions/work-contact-actions";
import {
  getDealFile,
  getDocumentUrl,
  moveDealDocument,
  prepareDealUpload,
  readDocumentAgain,
  registerDealDocument,
  setDealDocType,
  setNotNeeded,
  setPropertyFlags,
  type ActionResult,
  type DealFileView,
} from "@/lib/actions/deal-file-actions";
import { ALLOWED_DEAL_DOC_MIME, MAX_DEAL_DOC_BYTES, inferDealDocMime } from "@/lib/deal-upload";
import {
  apsReadingLine,
  CHECK_BY_HAND,
  conditionCardLayout,
  conditionEmailNotes,
  conditionStatusChip,
  type ConditionEmailNote,
  documentNote,
  governingHeading,
  noSignedApsLine,
  supportingLine,
} from "./condition-view";
import { dealBackfillLine, type DealBackfillSummary } from "@/lib/mail/deal-backfill-summary";

export interface DealDocumentsApi extends DealPeopleApi {
  getDealFile: (ref: DealRef) => Promise<ActionResult<DealFileView>>;
  setDealDocType: (documentId: string, docType: string) => Promise<ActionResult>;
  /** Puts the document back in the read queue, keeping its type. */
  readDocumentAgain: (documentId: string) => Promise<ActionResult>;
  moveDealDocument: (documentId: string, toRef: DealRef) => Promise<ActionResult>;
  setNotNeeded: (dealFileId: string, docType: string, notNeeded: boolean) => Promise<ActionResult>;
  setPropertyFlags: (
    dealFileId: string,
    flags: { rural?: boolean; condo?: boolean; newConstruction?: boolean },
  ) => Promise<ActionResult>;
  getDocumentUrl: (documentId: string) => Promise<ActionResult<{ url: string }>>;
  /** Puts the file in storage and records it. Resolves to "added" or "duplicate". */
  uploadDocument: (
    ref: DealRef,
    file: File,
    docType: string,
  ) => Promise<{ ok: true; result: "added" | "duplicate" } | { ok: false; error: string }>;
  /** Searches Outlook for the deal's address and files what it finds on this deal. */
  findInEmail: (ref: DealRef) => Promise<{ ok: true; summary: DealBackfillSummary } | { ok: false; error: string }>;
}

async function sha256Hex(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Browser to storage upload, then the server records it. */
async function uploadFromBrowser(
  ref: DealRef,
  file: File,
  docType: string,
): Promise<{ ok: true; result: "added" | "duplicate" } | { ok: false; error: string }> {
  // Some browsers leave File.type empty (iPhone HEIC photos, some Word files).
  const mimeType = inferDealDocMime(file.name, file.type);
  if (!ALLOWED_DEAL_DOC_MIME.has(mimeType)) {
    return { ok: false, error: "That file type is not supported. Use PDF, Word, a photo or plain text." };
  }
  if (file.size === 0) return { ok: false, error: "That file is empty." };
  if (file.size > MAX_DEAL_DOC_BYTES) return { ok: false, error: "That file is over 50 MB." };

  const sha256 = await sha256Hex(file);
  const meta = { fileName: file.name || "document", sha256, sizeBytes: file.size, mimeType };
  const prep = await prepareDealUpload({ ref, ...meta });
  if (!prep.ok) return prep;
  if (prep.alreadyOnFile) return { ok: true, result: "duplicate" };

  const { error } = await createClient()
    .storage.from("deal-documents")
    .upload(prep.path, file, { upsert: false, contentType: mimeType });
  // An object already at this path is the same bytes: count it as stored.
  if (error && !/already exists|duplicate/i.test(error.message)) {
    return { ok: false, error: "Could not store the document. Try again." };
  }
  const reg = await registerDealDocument({ dealFileId: prep.dealFileId, path: prep.path, docType, ...meta });
  if (!reg.ok) return reg;
  return { ok: true, result: reg.duplicate ? "duplicate" : "added" };
}

/** POST /api/deals/email-backfill. A run can take a few minutes. */
async function findInEmail(
  ref: DealRef,
): Promise<{ ok: true; summary: DealBackfillSummary } | { ok: false; error: string }> {
  try {
    const res = await fetch("/api/deals/email-backfill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ref),
    });
    const json = (await res.json().catch(() => null)) as (DealBackfillSummary & { error?: string }) | null;
    if (!res.ok || !json) return { ok: false, error: json?.error ?? "Could not search your email. Try again in a minute." };
    return { ok: true, summary: json };
  } catch {
    return { ok: false, error: "Could not search your email. Try again in a minute." };
  }
}

const realApi: DealDocumentsApi = {
  getDealFile,
  setDealDocType,
  readDocumentAgain,
  moveDealDocument,
  setNotNeeded,
  setPropertyFlags,
  getDocumentUrl,
  uploadDocument: uploadFromBrowser,
  findInEmail,
  listWorkContacts,
  saveWorkContact,
  addDealParty,
  removeDealParty,
  updateDealPartySide,
};

export interface MoveTarget {
  label: string;
  ref: DealRef;
}

function receivedLabel(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE, month: "short", day: "numeric", year: "numeric" });
}

function refKey(r: DealRef): string {
  return "pipelineDealId" in r ? `p:${r.pipelineDealId}` : `t:${r.transactionId}`;
}

const SELECT_CLASS =
  "h-9 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground";

export function DealDocumentsSheet({
  dealRef,
  title,
  open,
  onOpenChange,
  moveTargets,
  api = realApi,
}: {
  dealRef: DealRef;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Other deals a document can be moved to. Without it, Move is not offered. */
  moveTargets?: MoveTarget[];
  api?: DealDocumentsApi;
}) {
  const [view, setView] = useState<DealFileView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploadType, setUploadType] = useState<string>(OTHER_DOC_TYPE);
  const [dragging, setDragging] = useState(false);
  const [editingDocId, setEditingDocId] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [emailLine, setEmailLine] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // Set only by a checklist item's Upload button; cleared when the picker is cancelled.
  const itemType = useRef<string | null>(null);

  const key = refKey(dealRef);

  // The input mounts after the file loads. A cancelled picker fires a native "cancel" event.
  const hasView = view !== null;
  useEffect(() => {
    const input = fileInput.current;
    if (!input) return;
    const onCancel = () => {
      itemType.current = null;
    };
    input.addEventListener("cancel", onCancel);
    return () => input.removeEventListener("cancel", onCancel);
  }, [hasView]);

  const load = useCallback(async () => {
    const res = await api.getDealFile(dealRef);
    if (res.ok) {
      setView(res);
      setError(null);
    } else {
      setError(res.error);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, key]);

  useEffect(() => {
    if (!open) return;
    // Fetch on open. The callers mount the sheet only while open, so state starts fresh.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [open, load]);

  async function run(action: () => Promise<ActionResult>) {
    setBusy(true);
    setNotice(null);
    const res = await action();
    if (!res.ok) setError(res.error);
    else setError(null);
    await load();
    setBusy(false);
    return res.ok;
  }

  async function uploadFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (!list.length) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const messages: string[] = [];
    const failures: string[] = [];
    // A type picked from a checklist item's Upload button applies to that upload only.
    const chosenType = itemType.current ?? uploadType;
    itemType.current = null;
    for (const file of list) {
      const r = await api.uploadDocument(dealRef, file, chosenType);
      if (!r.ok) failures.push(list.length > 1 ? `${file.name}: ${r.error}` : r.error);
      else messages.push(r.result === "duplicate" ? `Already on file: ${file.name}` : `Added ${file.name}`);
    }
    setUploadType(OTHER_DOC_TYPE);
    setError(failures.length ? failures.join(" ") : null);
    setNotice(messages.length ? messages.join(". ") : null);
    await load();
    setBusy(false);
  }

  async function searchEmail() {
    setSearching(true);
    setError(null);
    setEmailLine(null);
    const res = await api.findInEmail(dealRef);
    if (res.ok) setEmailLine(dealBackfillLine(res.summary));
    else setError(res.error);
    await load();
    setSearching(false);
  }

  function chooseFor(docType: string) {
    itemType.current = docType;
    fileInput.current?.click();
  }

  async function openDocument(documentId: string) {
    // Open the tab inside the click so Safari does not block it, then point it at the link.
    const w = window.open("", "_blank");
    const res = await api.getDocumentUrl(documentId);
    if (!res.ok) {
      w?.close();
      setError(res.error);
      return;
    }
    if (w) {
      w.opener = null;
      w.location.href = res.url;
    } else {
      window.open(res.url, "_blank", "noopener,noreferrer");
    }
  }

  const docs = view?.documents ?? [];
  const checklist = view?.checklist ?? [];
  const required = checklist.filter((c) => c.item.required && c.status !== "not_needed");
  const presentCount = required.filter((c) => c.status === "present").length;
  const checklistIds = new Set(checklist.map((c) => c.item.id));
  const cardLayout = view?.apsRead ? conditionCardLayout(view.conditionRows, docs) : null;
  const emailNotes = conditionEmailNotes(view?.apsRead ? view.conditionRows : [], view?.conditionEmails ?? []);

  /** Takes an email note off the deal file and the morning list. The condition is unchanged. */
  async function dismissEmailNote(flagId: string): Promise<ActionResult> {
    try {
      const res = await fetch("/api/assistant/flags/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flagId }),
      });
      // 404: it was already dismissed somewhere else, so the reload clears it.
      if (res.ok || res.status === 404) return { ok: true };
      return { ok: false, error: "Couldn't dismiss that note. Try again." };
    } catch {
      return { ok: false, error: "Couldn't dismiss that note. Try again." };
    }
  }

  const emailNote = (n: ConditionEmailNote) => (
    <div
      key={n.flagId}
      data-testid="condition-email-note"
      className="mt-2 rounded-md border border-orange-200 bg-orange-50 p-2 text-xs text-foreground"
    >
      <p>{n.lead}</p>
      <p className="mt-1 whitespace-pre-wrap">&ldquo;{n.quote}&rdquo;</p>
      {n.subject && <p className="mt-1 text-muted-foreground">Subject: {n.subject}</p>}
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <span className="font-medium">{n.missing}</span>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto h-8"
          disabled={busy}
          aria-label="Dismiss this email note"
          onClick={() => run(() => dismissEmailNote(n.flagId))}
        >
          Dismiss
        </Button>
      </div>
    </div>
  );
  const strays = docs.filter((d) => !checklistIds.has(d.doc_type) && !cardLayout?.claimedDocIds.has(d.id));
  const targets = (moveTargets ?? []).filter((t) => refKey(t.ref) !== key);

  function docRow(d: DealDocument) {
    const editing = editingDocId === d.id;
    const note = documentNote(d);
    return (
      <li key={d.id} className="rounded-md border border-border bg-background px-3 py-2">
        <div className="flex items-start gap-2">
          <FileText className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="break-words text-sm font-medium text-foreground">{d.file_name}</p>
            <p className="text-xs text-muted-foreground">
              Received {receivedLabel(d.received_at)} · {d.source === "email" ? "Email" : "Uploaded"}
            </p>
            {note && (
              <p className="text-xs text-muted-foreground" data-testid="deal-document-note">
                {note}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button size="sm" variant="outline" className="h-8" onClick={() => openDocument(d.id)}>
              Open
            </Button>
            {(d.read_status === "failed" || (d.read_status === "read" && !!d.summary?.trim())) && (
              <Button
                size="sm"
                variant={d.read_status === "failed" ? "outline" : "ghost"}
                className={cn("h-8", d.read_status !== "failed" && "text-xs text-muted-foreground")}
                disabled={busy}
                data-testid="deal-document-read-again"
                onClick={() => run(() => api.readDocumentAgain(d.id))}
              >
                Read again
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="h-8"
              aria-expanded={editing}
              onClick={() => setEditingDocId(editing ? null : d.id)}
            >
              Change
            </Button>
          </div>
        </div>
        {editing && (
          <div className="mt-2 grid gap-2 border-t border-border pt-2 sm:grid-cols-2">
            <label className="text-xs text-muted-foreground">
              Document type
              <select
                className={cn(SELECT_CLASS, "mt-1")}
                value={d.doc_type}
                disabled={busy}
                onChange={(e) => run(() => api.setDealDocType(d.id, e.target.value))}
              >
                {DOC_TYPES.map((t) => (
                  <option key={t.id} value={t.id}>{t.label}</option>
                ))}
                <option value={OTHER_DOC_TYPE}>Other</option>
              </select>
            </label>
            {targets.length > 0 && (
              <label className="text-xs text-muted-foreground">
                Move to another deal
                <select
                  className={cn(SELECT_CLASS, "mt-1")}
                  value=""
                  disabled={busy}
                  onChange={async (e) => {
                    const t = targets.find((x) => refKey(x.ref) === e.target.value);
                    if (t && (await run(() => api.moveDealDocument(d.id, t.ref)))) setEditingDocId(null);
                  }}
                >
                  <option value="">Choose a deal</option>
                  {targets.map((t) => (
                    <option key={refKey(t.ref)} value={refKey(t.ref)}>{t.label}</option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}
      </li>
    );
  }

  const flag = (name: "rural" | "condo" | "newConstruction", label: string, on: boolean) => (
    <label key={name} className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-sm">
      <span>{label}</span>
      <Switch
        checked={on}
        disabled={busy || !view}
        aria-label={label}
        onCheckedChange={(v) => view && run(() => api.setPropertyFlags(view.file.id, { [name]: v }))}
      />
    </label>
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full gap-0 overflow-y-auto p-0 sm:max-w-xl" data-testid="deal-documents-sheet">
        <SheetHeader className="border-b border-border p-4 pr-12">
          <SheetTitle className="break-words">{title || "Deal documents"}</SheetTitle>
          <SheetDescription data-testid="deal-documents-count">
            {view ? `${presentCount} of ${required.length} on file` : "Loading the deal file"}
          </SheetDescription>
        </SheetHeader>

        <div className="space-y-5 p-4">
          {error && (
            <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground">
              {notice}
            </p>
          )}

          {!view && !error && (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading
            </p>
          )}

          {view && (
            <>
              <section aria-label="Find documents in my email" className="space-y-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || searching}
                  onClick={() => void searchEmail()}
                  data-testid="deal-documents-find-in-email"
                >
                  {searching ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />
                  ) : (
                    <Mail className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                  )}
                  Find documents in my email
                </Button>
                {searching && (
                  <p role="status" className="text-sm text-muted-foreground">
                    Searching your email for this deal…
                  </p>
                )}
                {!searching && emailLine && (
                  <p role="status" className="text-sm text-foreground" data-testid="deal-documents-email-result">
                    {emailLine}
                  </p>
                )}
              </section>

              <section aria-label="Property details" className="grid gap-2 sm:grid-cols-3">
                {flag("rural", "Rural", view.file.rural)}
                {flag("condo", "Condo", view.file.condo)}
                {flag("newConstruction", "New construction", view.file.new_construction)}
              </section>

              <section aria-label="Add a document" className="space-y-2">
                <div
                  onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragging(false);
                    itemType.current = null;
                    void uploadFiles(e.dataTransfer.files);
                  }}
                  className={cn(
                    "flex flex-col items-center gap-2 rounded-lg border-2 border-dashed px-4 py-5 text-center",
                    dragging ? "border-primary bg-primary/5" : "border-border",
                  )}
                >
                  <UploadCloud className="h-5 w-5 text-muted-foreground" aria-hidden />
                  <p className="text-sm text-muted-foreground">Drop a document here, or choose one.</p>
                  <label className="w-full max-w-xs text-left text-xs text-muted-foreground">
                    Document type
                    <select
                      className={cn(SELECT_CLASS, "mt-1")}
                      value={uploadType}
                      disabled={busy}
                      onChange={(e) => setUploadType(e.target.value)}
                    >
                      <option value={OTHER_DOC_TYPE}>Other</option>
                      {DOC_TYPES.map((t) => (
                        <option key={t.id} value={t.id}>{t.label}</option>
                      ))}
                    </select>
                  </label>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      itemType.current = null;
                      fileInput.current?.click();
                    }}
                  >
                    {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
                    Choose a file
                  </Button>
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    hidden
                    data-testid="deal-documents-file-input"
                    accept="application/pdf,image/*,text/plain,.doc,.docx,.txt"
                    onChange={(e) => {
                      if (e.target.files) void uploadFiles(e.target.files);
                      e.target.value = "";
                    }}
                  />
                </div>
              </section>

              <DealPeopleSection
                api={api}
                dealFileId={view.file.id}
                parties={view.parties}
                dealSide={view.dealSide}
                onChanged={load}
              />

              {DEAL_FOLDERS.map((folder) => {
                const rows = checklist.filter(
                  (c) => c.item.folder === folder.id && !(cardLayout && cardLayout.hiddenItemIds.has(c.item.id)),
                );
                const isConditions = folder.id === "conditions";
                const condRows = isConditions && view.apsRead ? view.conditionRows : [];
                const readingLine = isConditions ? apsReadingLine(view.apsRead, docs) : null;
                const unsignedLine = isConditions ? noSignedApsLine(view.governing, docs) : null;
                const governingId = isConditions ? view.governing?.documentId ?? null : null;
                if (!rows.length && !condRows.length && !readingLine && !unsignedLine && !(isConditions && view.governing)) return null;
                return (
                  <section key={folder.id} aria-label={folder.label} className="space-y-2">
                    <h3 className="text-sm font-semibold text-foreground">{folder.label}</h3>
                    {readingLine && (
                      <p className="text-sm text-muted-foreground" data-testid="deal-documents-aps-reading">
                        {readingLine}
                      </p>
                    )}
                    {unsignedLine && (
                      <p className="text-sm text-muted-foreground" data-testid="deal-documents-no-signed-aps">
                        {unsignedLine}
                      </p>
                    )}
                    {isConditions && view.governing && governingId && (
                      <div className="flex flex-wrap items-center gap-2" data-testid="deal-documents-governing">
                        <p className="text-sm text-muted-foreground">{governingHeading(view.governing)}</p>
                        <Button size="sm" variant="outline" className="h-8" onClick={() => openDocument(governingId)}>
                          Open
                        </Button>
                      </div>
                    )}
                    {isConditions && emailNotes.unplaced.length > 0 && (
                      <div data-testid="condition-emails-unplaced">
                        <p className="text-sm font-medium text-foreground">
                          {CHECK_BY_HAND}: an email says a condition is met, and it isn&apos;t clear which one.
                        </p>
                        {emailNotes.unplaced.map(emailNote)}
                      </div>
                    )}
                    {condRows.length > 0 && (
                      <ul className="space-y-2" data-testid="deal-conditions">
                        {condRows.map((row) => {
                          const support = supportingLine(row);
                          const notes = emailNotes.byCondition.get(row.condition.id) ?? [];
                          return (
                            <li key={row.condition.id} className="rounded-lg border border-border p-3">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="text-sm font-medium text-foreground">{row.condition.label}</span>
                                <span className="text-xs text-muted-foreground">{row.deadlineLabel}</span>
                                <span
                                  className={cn(
                                    "ml-auto rounded-full px-2 py-0.5 text-[11px] font-semibold",
                                    row.status === "open" && notes.length === 0 && "bg-amber-50 text-amber-700",
                                    row.status === "open" && notes.length > 0 && "bg-orange-100 text-orange-800",
                                    row.status === "fulfilled" && "bg-emerald-50 text-emerald-700",
                                    row.status === "waived" && "bg-slate-100 text-slate-600",
                                  )}
                                >
                                  {conditionStatusChip(row, notes.length > 0)}
                                </span>
                              </div>
                              {notes.map(emailNote)}
                              {support && (
                                <div className="mt-2 flex flex-wrap items-center gap-2">
                                  <span className="text-xs text-muted-foreground">{support}</span>
                                  {!row.supportingPresent && row.supportingDocType && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      className="h-8"
                                      disabled={busy}
                                      aria-label={`Upload ${docTypeLabel(row.supportingDocType)}`}
                                      onClick={() => chooseFor(row.supportingDocType as string)}
                                    >
                                      Upload
                                    </Button>
                                  )}
                                </div>
                              )}
                              {(cardLayout?.docsByCondition.get(row.condition.id) ?? []).length > 0 && (
                                <ul className="mt-2 space-y-2">
                                  {(cardLayout?.docsByCondition.get(row.condition.id) ?? []).map(docRow)}
                                </ul>
                              )}
                              <details className="mt-2">
                                <summary className="cursor-pointer text-xs text-muted-foreground">Clause</summary>
                                <p className="mt-1 whitespace-pre-wrap text-xs text-foreground">{row.condition.clause_quote}</p>
                              </details>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    <ul className="space-y-2">
                      {rows.map(({ item, status }) => {
                        const itemDocs = docs.filter((d) => d.doc_type === item.id);
                        return (
                          <li key={item.id} data-status={status} className="rounded-lg border border-border p-3">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="text-sm font-medium text-foreground">{item.label}</span>
                              {!item.required && <span className="text-xs text-muted-foreground">Optional</span>}
                              <span
                                className={cn(
                                  "ml-auto rounded-full px-2 py-0.5 text-[11px] font-semibold",
                                  status === "present" && "bg-emerald-50 text-emerald-700",
                                  status === "missing" && "bg-amber-50 text-amber-700",
                                  status === "not_needed" && "bg-slate-100 text-slate-600",
                                )}
                              >
                                {status === "present" ? "On file" : status === "missing" ? "Missing" : "Not needed"}
                              </span>
                            </div>
                            {itemDocs.length > 0 && <ul className="mt-2 space-y-2">{itemDocs.map(docRow)}</ul>}
                            {status === "missing" && (
                              <div className="mt-2 flex gap-2">
                                <Button size="sm" variant="outline" className="h-8" disabled={busy} onClick={() => chooseFor(item.id)}>
                                  Upload
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-8"
                                  disabled={busy}
                                  onClick={() => run(() => api.setNotNeeded(view.file.id, item.id, true))}
                                >
                                  Not needed
                                </Button>
                              </div>
                            )}
                            {status === "not_needed" && (
                              <div className="mt-2">
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-8"
                                  disabled={busy}
                                  onClick={() => run(() => api.setNotNeeded(view.file.id, item.id, false))}
                                >
                                  Needed after all
                                </Button>
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                );
              })}

              {strays.length > 0 && (
                <section aria-label="Other documents" className="space-y-2">
                  <h3 className="text-sm font-semibold text-foreground">Other documents</h3>
                  <ul className="space-y-2">
                    {strays.map((d) => (
                      <li key={d.id} className="space-y-1">
                        <p className="text-xs text-muted-foreground">{docTypeLabel(d.doc_type)}</p>
                        <ul>{docRow(d)}</ul>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
