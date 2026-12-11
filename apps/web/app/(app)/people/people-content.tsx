"use client";

/**
 * People I work with: inspectors, lenders, lawyers, other agents and the rest.
 * They are not clients. They live in their own table, so they never show in
 * CRM lists, Flight Control, check-ins or client counts.
 *
 * `api` and `docsApi` are seams for local previews with made-up data.
 * Production callers leave them out and get the real server actions.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Contact, Loader2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { DealRef } from "@agent-runway/core/lib/deal-documents/deal-files";
import type { WorkContact, WorkContactRole } from "@agent-runway/core/types/database";
import type { ActionResult } from "@/lib/actions/deal-file-actions";
import {
  deleteWorkContact,
  dealsForWorkContact,
  listWorkContacts,
  saveWorkContact,
  type WorkContactDeal,
  type WorkContactInput,
  type WorkContactWithCount,
} from "@/lib/actions/work-contact-actions";
import { WORK_CONTACT_ROLES, workContactRoleLabel } from "@/lib/work-contacts";
import { DealDocumentsSheet, type DealDocumentsApi } from "@/components/deal-documents/deal-documents-sheet";
import { EMPTY_PERSON, PersonFields, SELECT_CLASS, type PersonDraft } from "@/components/people/person-fields";

export interface PeopleApi {
  listWorkContacts: (
    query?: string,
    role?: WorkContactRole,
  ) => Promise<ActionResult<{ contacts: WorkContactWithCount[] }>>;
  saveWorkContact: (input: WorkContactInput) => Promise<ActionResult<{ contact: WorkContact }>>;
  deleteWorkContact: (id: string) => Promise<ActionResult>;
  dealsForWorkContact: (id: string) => Promise<ActionResult<{ deals: WorkContactDeal[] }>>;
}

const realApi: PeopleApi = { listWorkContacts, saveWorkContact, deleteWorkContact, dealsForWorkContact };

const SIDE_LABEL = { buyer: "Buyer", seller: "Seller", both: "Buyer and seller" } as const;

function stateLabel(d: WorkContactDeal): string {
  const s = d.state.charAt(0).toUpperCase() + d.state.slice(1);
  return d.kind === "stage" ? `Stage: ${s}` : `Status: ${s}`;
}

function refKey(r: DealRef): string {
  return "pipelineDealId" in r ? `p:${r.pipelineDealId}` : `t:${r.transactionId}`;
}

function draftOf(c: WorkContactWithCount): PersonDraft {
  return {
    name: c.name,
    role: c.role,
    company: c.company ?? "",
    email: c.email ?? "",
    phone: c.phone ?? "",
    notes: c.notes ?? "",
    trusted: !!c.confirmed_at,
  };
}

export function PeopleContent({
  api = realApi,
  docsApi,
}: {
  api?: PeopleApi;
  docsApi?: DealDocumentsApi;
}) {
  const [contacts, setContacts] = useState<WorkContactWithCount[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [role, setRole] = useState<WorkContactRole | "">("");
  // `null` = closed, "new" = adding, otherwise the person being viewed.
  const [open, setOpen] = useState<WorkContactWithCount | "new" | null>(null);
  const [docsFor, setDocsFor] = useState<{ ref: DealRef; title: string } | null>(null);

  const load = useCallback(async () => {
    const res = await api.listWorkContacts();
    if (res.ok) {
      setContacts(res.contacts);
      setError(null);
    } else {
      setError(res.error);
    }
  }, [api]);

  useEffect(() => {
    // Fetch on mount.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (contacts ?? []).filter(
      (c) =>
        (!role || c.role === role) &&
        (!needle || [c.name, c.company, c.email, c.phone].some((f) => (f ?? "").toLowerCase().includes(needle))),
    );
  }, [contacts, query, role]);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-5 py-2 sm:px-6 sm:py-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight">
            <Contact className="h-5 w-5 text-primary" aria-hidden />
            People I work with
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Inspectors, lenders, lawyers and others on your deals. They are not clients and never show in your CRM.
          </p>
        </div>
        <Button size="sm" onClick={() => setOpen("new")}>
          <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden /> Add person
        </Button>
      </div>

      <div className="grid gap-2 sm:grid-cols-[1fr_14rem]">
        <Input
          aria-label="Search people"
          placeholder="Search by name, company, email or phone"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          aria-label="Filter by role"
          className={SELECT_CLASS}
          value={role}
          onChange={(e) => setRole(e.target.value as WorkContactRole | "")}
        >
          <option value="">All roles</option>
          {WORK_CONTACT_ROLES.map((r) => (
            <option key={r.id} value={r.id}>{r.label}</option>
          ))}
        </select>
      </div>

      {error && (
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
      )}

      {!contacts && !error && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading
        </p>
      )}

      {contacts && contacts.length === 0 && (
        <p className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
          No one saved yet. Add the people you work with, then put them on a deal from its documents panel.
        </p>
      )}
      {contacts && contacts.length > 0 && shown.length === 0 && (
        <p className="text-sm text-muted-foreground">No one matches that search.</p>
      )}

      {shown.length > 0 && (
        <ul className="space-y-2" data-testid="people-list">
          {shown.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => setOpen(c)}
                className="flex w-full items-center gap-3 rounded-lg border border-border bg-background px-3 py-2.5 text-left hover:bg-muted/50"
              >
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm font-medium text-foreground">{c.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {workContactRoleLabel(c.role)}{c.company ? ` · ${c.company}` : ""}
                  </p>
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {c.dealCount} {c.dealCount === 1 ? "deal" : "deals"}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {open && (
        <PersonDialog
          key={open === "new" ? "new" : open.id}
          person={open === "new" ? null : open}
          api={api}
          onClose={() => setOpen(null)}
          onChanged={load}
          onOpenDeal={(ref, title) => {
            setOpen(null);
            setDocsFor({ ref, title });
          }}
        />
      )}

      {docsFor && (
        <DealDocumentsSheet
          key={refKey(docsFor.ref)}
          dealRef={docsFor.ref}
          title={docsFor.title || "Deal documents"}
          open
          onOpenChange={(o) => {
            if (!o) {
              setDocsFor(null);
              void load();
            }
          }}
          {...(docsApi ? { api: docsApi } : {})}
        />
      )}
    </div>
  );
}

function PersonDialog({
  person,
  api,
  onClose,
  onChanged,
  onOpenDeal,
}: {
  person: WorkContactWithCount | null;
  api: PeopleApi;
  onClose: () => void;
  onChanged: () => Promise<void>;
  onOpenDeal: (ref: DealRef, title: string) => void;
}) {
  const [draft, setDraft] = useState<PersonDraft>(person ? draftOf(person) : EMPTY_PERSON);
  const [deals, setDeals] = useState<WorkContactDeal[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingRemove, setConfirmingRemove] = useState(false);

  const personId = person?.id;
  useEffect(() => {
    if (!personId) return;
    let live = true;
    void api.dealsForWorkContact(personId).then((res) => {
      if (!live) return;
      if (res.ok) setDeals(res.deals);
      else setError(res.error);
    });
    return () => { live = false; };
  }, [api, personId]);

  async function save() {
    setBusy(true);
    setError(null);
    // Trust is sent only when the box changed (or for someone new), so
    // opening a person to fix a phone number never answers the morning list's question.
    const { trusted, ...fields } = draft;
    const trustChanged = !person || trusted !== !!person.confirmed_at;
    const res = await api.saveWorkContact({ id: person?.id, ...fields, ...(trustChanged ? { trusted } : {}) });
    if (!res.ok) {
      setError(res.error);
      setBusy(false);
      return;
    }
    await onChanged();
    setBusy(false);
    onClose();
  }

  async function remove() {
    if (!person) return;
    setBusy(true);
    setError(null);
    const res = await api.deleteWorkContact(person.id);
    if (!res.ok) {
      setError(res.error);
      setBusy(false);
      return;
    }
    await onChanged();
    setBusy(false);
    onClose();
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-xl" data-testid="person-dialog">
        <DialogHeader>
          <DialogTitle>{person ? person.name : "Add person"}</DialogTitle>
          <DialogDescription>
            {person ? workContactRoleLabel(person.role) : "Someone you work with on deals."}
          </DialogDescription>
        </DialogHeader>

        {error && (
          <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
        )}

        <PersonFields
          value={draft}
          onChange={setDraft}
          withNotes
          disabled={busy}
          trustUnanswered={!!person && !person.confirmed_at && !person.trust_declined_at}
        />

        {person && (
          <section aria-label="Deals" className="space-y-2">
            <h3 className="text-sm font-semibold text-foreground">Deals</h3>
            {!deals && !error && (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading
              </p>
            )}
            {deals && deals.length === 0 && (
              <p className="text-sm text-muted-foreground">Not on any deal yet.</p>
            )}
            {deals && deals.length > 0 && (
              <ul className="space-y-2">
                {deals.map((d) => (
                  <li key={d.partyId} className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm font-medium text-foreground">{d.address || "No address"}</p>
                      <p className="text-xs text-muted-foreground">
                        {workContactRoleLabel(d.role)} · {SIDE_LABEL[d.side] ?? "Buyer and seller"} · {stateLabel(d)}
                      </p>
                    </div>
                    <Button size="sm" variant="outline" className="h-8 shrink-0" onClick={() => onOpenDeal(d.ref, d.address)}>
                      Documents
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        <DialogFooter className={cn("sm:justify-between")}>
          {person ? (
            confirmingRemove ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">
                  Remove this person from your list and from their deals? Documents stay.
                </span>
                <Button size="sm" variant="destructive" disabled={busy} onClick={remove}>Remove</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmingRemove(false)}>Keep</Button>
              </div>
            ) : (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmingRemove(true)}>
                Remove person
              </Button>
            )
          ) : <span />}
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button size="sm" disabled={busy || !draft.name.trim()} onClick={save}>
              {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
              Save
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
