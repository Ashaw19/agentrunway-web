"use client";

/**
 * "People on this deal": who is on the deal and in what role, add someone
 * already saved (search) or a new person, take someone off. Taking someone off
 * only removes the link; the person stays in People I work with. A realtor is
 * the listing agent or the buyer's agent on the deal, guessed from Andrew's
 * side and changeable on the row.
 */

import { useEffect, useMemo, useState } from "react";
import { Loader2, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { AgentSide, DealParty, WorkContact, WorkContactRole } from "@agent-runway/core/types/database";
import type { ActionResult } from "@/lib/actions/deal-file-actions";
import type {
  WorkContactInput,
  WorkContactWithCount,
} from "@/lib/actions/work-contact-actions";
import {
  AGENT_SIDES,
  WORK_CONTACT_ROLES,
  dealRoleLabel,
  isRealtorRole,
  likelyOtherAgentSide,
  workContactRoleLabel,
  workContactSearchFields,
} from "@agent-runway/core/lib/work-contacts";
import { EMPTY_PERSON, PersonFields, SELECT_CLASS, type PersonDraft } from "@/components/people/person-fields";

export interface DealPeopleApi {
  listWorkContacts: (
    query?: string,
    role?: WorkContactRole,
  ) => Promise<ActionResult<{ contacts: WorkContactWithCount[] }>>;
  saveWorkContact: (input: WorkContactInput) => Promise<ActionResult<{ contact: WorkContact }>>;
  addDealParty: (
    dealFileId: string,
    workContactId: string,
    role: WorkContactRole,
    agentSide?: AgentSide | null,
  ) => Promise<ActionResult<{ partyId: string }>>;
  removeDealParty: (id: string) => Promise<ActionResult>;
  updateDealPartySide: (id: string, agentSide: AgentSide | null) => Promise<ActionResult>;
}

/** The side select's value: a side, or "" for not known. */
function sideValue(side: AgentSide | null | undefined): AgentSide | "" {
  return side ?? "";
}

function SideSelect({
  value,
  onChange,
  disabled,
  label,
  className,
}: {
  value: AgentSide | "";
  onChange: (next: AgentSide | null) => void;
  disabled?: boolean;
  label: string;
  className?: string;
}) {
  return (
    <select
      aria-label={label}
      className={cn(SELECT_CLASS, className)}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange((e.target.value || null) as AgentSide | null)}
    >
      <option value="">Side not set</option>
      {AGENT_SIDES.map((s) => (
        <option key={s.id} value={s.id}>{s.label}</option>
      ))}
    </select>
  );
}

type Party = DealParty & { work_contact: WorkContact | null };

export function DealPeopleSection({
  api,
  dealFileId,
  parties,
  dealSide,
  onChanged,
}: {
  api: DealPeopleApi;
  dealFileId: string;
  parties: Party[];
  /** Andrew's side of the deal; the other realtor's side is guessed from it. */
  dealSide?: "buyer" | "seller" | "both";
  onChanged: () => Promise<void>;
}) {
  const guessedSide = likelyOtherAgentSide(dealSide);
  const [adding, setAdding] = useState(false);
  const [mode, setMode] = useState<"existing" | "new">("existing");
  const [contacts, setContacts] = useState<WorkContactWithCount[] | null>(null);
  const [query, setQuery] = useState("");
  const [dealRole, setDealRole] = useState<WorkContactRole | "">("");
  const [agentSide, setAgentSide] = useState<AgentSide | "">(sideValue(guessedSide));
  const [draft, setDraft] = useState<PersonDraft>(EMPTY_PERSON);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!adding || contacts) return;
    let live = true;
    void api.listWorkContacts().then((res) => {
      if (!live) return;
      if (res.ok) setContacts(res.contacts);
      else setError(res.error);
    });
    return () => { live = false; };
  }, [adding, contacts, api]);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (contacts ?? [])
      .filter((c) => !needle || workContactSearchFields(c).some((f) => (f ?? "").toLowerCase().includes(needle)))
      .slice(0, 20);
  }, [contacts, query]);

  function close() {
    setAdding(false);
    setQuery("");
    setDealRole("");
    setAgentSide(sideValue(guessedSide));
    setDraft(EMPTY_PERSON);
    setError(null);
  }

  async function link(contactId: string, role: WorkContactRole) {
    const res = await api.addDealParty(dealFileId, contactId, role, isRealtorRole(role) ? agentSide || null : null);
    if (!res.ok) {
      setError(res.error);
      return false;
    }
    return true;
  }

  async function addExisting(c: WorkContactWithCount) {
    setBusy(true);
    setError(null);
    if (await link(c.id, dealRole || c.role)) {
      await onChanged();
      close();
    }
    setBusy(false);
  }

  async function addNew() {
    setBusy(true);
    setError(null);
    const saved = await api.saveWorkContact({ ...draft });
    if (!saved.ok) {
      setError(saved.error);
    } else if (await link(saved.contact.id, saved.contact.role)) {
      setContacts(null);
      await onChanged();
      close();
    }
    setBusy(false);
  }

  async function changeSide(id: string, side: AgentSide | null) {
    setBusy(true);
    setError(null);
    const res = await api.updateDealPartySide(id, side);
    if (!res.ok) setError(res.error);
    await onChanged();
    setBusy(false);
  }

  async function remove(id: string) {
    setBusy(true);
    setError(null);
    const res = await api.removeDealParty(id);
    if (!res.ok) setError(res.error);
    await onChanged();
    setBusy(false);
  }

  return (
    <section aria-label="People on this deal" className="space-y-2" data-testid="deal-people">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">People on this deal</h3>
        {!adding && (
          <Button size="sm" variant="outline" className="h-8" onClick={() => setAdding(true)}>
            <UserPlus className="mr-1.5 h-3.5 w-3.5" aria-hidden /> Add person
          </Button>
        )}
      </div>

      {parties.length === 0 && !adding && (
        <p className="text-sm text-muted-foreground">No one added yet.</p>
      )}

      {parties.length > 0 && (
        <ul className="space-y-2">
          {parties.map((p) => (
            <li key={p.id} className="flex items-start gap-2 rounded-md border border-border bg-background px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-medium text-foreground">
                  {p.work_contact?.name ?? "Unknown person"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {dealRoleLabel(p.role, p.agent_side)}
                  {p.work_contact?.company ? ` · ${p.work_contact.company}` : ""}
                  {p.work_contact?.email ? ` · ${p.work_contact.email}` : ""}
                  {p.work_contact?.phone ? ` · ${p.work_contact.phone}` : ""}
                  {p.work_contact?.office_phone ? ` · Office ${p.work_contact.office_phone}` : ""}
                </p>
                {isRealtorRole(p.role) && (
                  <SideSelect
                    label={`${p.work_contact?.name ?? "Realtor"}'s side on this deal`}
                    className="mt-1.5 h-8 w-44"
                    value={sideValue(p.agent_side)}
                    disabled={busy}
                    onChange={(side) => void changeSide(p.id, side)}
                  />
                )}
              </div>
              <Button size="sm" variant="ghost" className="h-8 shrink-0" disabled={busy} onClick={() => remove(p.id)}>
                Take off deal
              </Button>
            </li>
          ))}
        </ul>
      )}

      {adding && (
        <div className="space-y-3 rounded-lg border border-border p-3">
          <div className="flex gap-2" role="tablist" aria-label="Add a person">
            {(["existing", "new"] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                onClick={() => { setMode(m); setError(null); }}
                className={cn(
                  "rounded-full border px-3 py-1 text-xs font-medium",
                  mode === m ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground",
                )}
              >
                {m === "existing" ? "Someone I have saved" : "New person"}
              </button>
            ))}
          </div>

          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}

          {mode === "existing" ? (
            <div className="space-y-2">
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="text-xs text-muted-foreground">
                  Search
                  <Input className="mt-1" value={query} placeholder="Name, company or email" onChange={(e) => setQuery(e.target.value)} />
                </label>
                <label className="text-xs text-muted-foreground">
                  Role on this deal
                  <select
                    className={cn(SELECT_CLASS, "mt-1")}
                    value={dealRole}
                    onChange={(e) => setDealRole(e.target.value as WorkContactRole | "")}
                  >
                    <option value="">Their usual role</option>
                    {WORK_CONTACT_ROLES.map((r) => (
                      <option key={r.id} value={r.id}>{r.label}</option>
                    ))}
                  </select>
                </label>
                <label className="text-xs text-muted-foreground sm:col-span-2">
                  If they&apos;re a realtor, their side on this deal
                  <SideSelect
                    label="A realtor's side on this deal"
                    className="mt-1 sm:w-56"
                    value={agentSide}
                    onChange={(side) => setAgentSide(side ?? "")}
                  />
                </label>
              </div>
              {!contacts && !error && (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading
                </p>
              )}
              {contacts && matches.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  {contacts.length === 0 ? "You have not saved anyone yet. Use New person." : "No one matches that search."}
                </p>
              )}
              <ul className="space-y-1">
                {matches.map((c) => (
                  <li key={c.id} className="flex items-center gap-2 rounded-md border border-border px-3 py-1.5">
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm text-foreground">{c.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {workContactRoleLabel(c.role)}{c.company ? ` · ${c.company}` : ""}
                      </p>
                    </div>
                    <Button size="sm" className="h-8" disabled={busy} onClick={() => addExisting(c)}>Add</Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="space-y-2">
              <PersonFields value={draft} onChange={setDraft} disabled={busy} />
              {isRealtorRole(draft.role) && (
                <label className="block text-xs text-muted-foreground">
                  Their side on this deal
                  <SideSelect
                    label="Their side on this deal"
                    className="mt-1 sm:w-56"
                    value={agentSide}
                    disabled={busy}
                    onChange={(side) => setAgentSide(side ?? "")}
                  />
                </label>
              )}
              <Button size="sm" disabled={busy || !draft.name.trim()} onClick={addNew}>
                {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
                Save and add to deal
              </Button>
            </div>
          )}

          <Button size="sm" variant="ghost" onClick={close} disabled={busy}>Cancel</Button>
        </div>
      )}
      {!adding && error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    </section>
  );
}
