"use client";

/**
 * People I work with: realtors, inspectors, lenders, lawyers and the rest.
 * They are not clients. They live in their own table, so they never show in
 * CRM lists, Flight Control, check-ins or client counts.
 *
 * `api` and `docsApi` are seams for local previews with made-up data.
 * Production callers leave them out and get the real server actions.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Contact, Globe, ListPlus, Loader2, Mail, Phone, Plus } from "lucide-react";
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
  importRealtors,
  listWorkContacts,
  saveWorkContact,
  type WorkContactDeal,
  type WorkContactInput,
  type WorkContactWithCount,
} from "@/lib/actions/work-contact-actions";
import {
  WORK_CONTACT_ROLES,
  dealRoleLabel,
  isRealtorRole,
  workContactRoleLabel,
  workContactSearchFields,
} from "@agent-runway/core/lib/work-contacts";
import { DealDocumentsSheet, type DealDocumentsApi } from "@/components/deal-documents/deal-documents-sheet";
import { EMPTY_PERSON, EMPTY_REALTOR, PersonFields, SELECT_CLASS, type PersonDraft } from "@/components/people/person-fields";
import { RealtorImportDialog, type ImportRealtorsFn } from "@/components/people/realtor-import-dialog";

export interface PeopleApi {
  listWorkContacts: (
    query?: string,
    role?: WorkContactRole,
  ) => Promise<ActionResult<{ contacts: WorkContactWithCount[] }>>;
  saveWorkContact: (input: WorkContactInput) => Promise<ActionResult<{ contact: WorkContact }>>;
  deleteWorkContact: (id: string) => Promise<ActionResult>;
  dealsForWorkContact: (id: string) => Promise<ActionResult<{ deals: WorkContactDeal[] }>>;
  importRealtors: ImportRealtorsFn;
}

const realApi: PeopleApi = { listWorkContacts, saveWorkContact, deleteWorkContact, dealsForWorkContact, importRealtors };

/** The filter: a role, or realtors on Andrew's team / at other brokerages. */
type PeopleFilter = WorkContactRole | "team" | "other_brokerages" | "";

function matchesFilter(c: WorkContactWithCount, filter: PeopleFilter): boolean {
  if (!filter) return true;
  if (filter === "team") return isRealtorRole(c.role) && c.on_my_team;
  if (filter === "other_brokerages") return isRealtorRole(c.role) && !c.on_my_team;
  return c.role === filter;
}

/** A website as a link: a bare "www.example.ca" opens over https. */
function websiteHref(site: string): string {
  return /^https?:\/\//i.test(site) ? site : `https://${site}`;
}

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
    officePhone: c.office_phone ?? "",
    website: c.website ?? "",
    onMyTeam: !!c.on_my_team,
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
  const [role, setRole] = useState<PeopleFilter>("");
  // `null` = closed, "new" = adding, otherwise the person being viewed.
  const [open, setOpen] = useState<WorkContactWithCount | "new" | null>(null);
  const [importing, setImporting] = useState(false);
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
        matchesFilter(c, role) &&
        (!needle || workContactSearchFields(c).some((f) => (f ?? "").toLowerCase().includes(needle))),
    );
  }, [contacts, query, role]);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-5 py-2 sm:px-6 sm:py-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight">
            <Contact className="h-5 w-5 text-primary" aria-hidden />
            People I work with
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Realtors, inspectors, lenders, lawyers and others on your deals. They are not clients and never show in your CRM.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2 sm:justify-end">
          <Button size="sm" variant="outline" onClick={() => setImporting(true)} disabled={!contacts}>
            <ListPlus className="mr-1.5 h-3.5 w-3.5" aria-hidden /> Add realtors from a list
          </Button>
          <Button size="sm" onClick={() => setOpen("new")}>
            <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden /> Add person
          </Button>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-[1fr_14rem]">
        <Input
          aria-label="Search people"
          placeholder="Search by name, brokerage or company, email or phone"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          aria-label="Filter by role"
          className={SELECT_CLASS}
          value={role}
          onChange={(e) => setRole(e.target.value as PeopleFilter)}
        >
          <option value="">All roles</option>
          <option value="co_op_agent">Realtors</option>
          <option value="team">Realtors on my team</option>
          <option value="other_brokerages">Realtors not on my team</option>
          {WORK_CONTACT_ROLES.filter((r) => !isRealtorRole(r.id)).map((r) => (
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
                    {isRealtorRole(c.role) && c.on_my_team ? " · My team" : ""}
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

      {importing && contacts && (
        <RealtorImportDialog
          existing={contacts.map((c) => ({ name: c.name, email: c.email }))}
          importRealtors={api.importRealtors}
          onClose={() => setImporting(false)}
          onImported={load}
        />
      )}

      {open && (
        <PersonDialog
          newRole={role === "co_op_agent" || role === "team" || role === "other_brokerages" ? "realtor" : "any"}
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
  newRole = "any",
  api,
  onClose,
  onChanged,
  onOpenDeal,
}: {
  person: WorkContactWithCount | null;
  /** A new person starts as a realtor when the list is showing realtors. */
  newRole?: "realtor" | "any";
  api: PeopleApi;
  onClose: () => void;
  onChanged: () => Promise<void>;
  onOpenDeal: (ref: DealRef, title: string) => void;
}) {
  const [draft, setDraft] = useState<PersonDraft>(
    person ? draftOf(person) : newRole === "realtor" ? EMPTY_REALTOR : EMPTY_PERSON,
  );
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

        {person && (person.email || person.phone || person.office_phone || person.website) && (
          <div className="flex flex-wrap gap-2" aria-label="Get in touch">
            {person.phone && (
              <a href={`tel:${person.phone}`} className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted/50">
                <Phone className="h-3.5 w-3.5" aria-hidden /> {isRealtorRole(person.role) ? "Cell" : "Call"}
              </a>
            )}
            {person.office_phone && (
              <a href={`tel:${person.office_phone}`} className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted/50">
                <Phone className="h-3.5 w-3.5" aria-hidden /> Office
              </a>
            )}
            {person.email && (
              <a href={`mailto:${person.email}`} className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted/50">
                <Mail className="h-3.5 w-3.5" aria-hidden /> Email
              </a>
            )}
            {person.website && (
              <a href={websiteHref(person.website)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted/50">
                <Globe className="h-3.5 w-3.5" aria-hidden /> Website
              </a>
            )}
          </div>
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
                        {dealRoleLabel(d.role, d.agentSide)} · Your side: {SIDE_LABEL[d.side] ?? "Buyer and seller"} · {stateLabel(d)}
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
