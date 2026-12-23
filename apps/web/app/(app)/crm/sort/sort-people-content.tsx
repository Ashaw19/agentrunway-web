"use client";

/**
 * The sorting screen: everyone as family, friends or clients without opening
 * each profile. Tick a bunch, press Family, Friend or Client. Family or
 * friend, and client, are separate: someone can be both, so each of those
 * changes only its own label, and "+ client" sets the two at once (a person
 * leaves Not sorted after the first press). Every change has an Undo.
 */

import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { ArrowLeft, Check, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { relativeDate } from "@/lib/crm/relative-date";
import {
  circleOf, groupsOf, isClientPerson, ACQUAINTANCE, CIRCLE_LABELS,
  type PeopleGroup, type SavedCircle,
} from "@agent-runway/core/lib/people-groups";

export interface SortPerson {
  id:              string;
  name:            string;
  status:          string | null;
  personal_circle: SavedCircle | null;
  is_client:       boolean;
  last_contact_at: string | null;
  /** A deal on record or a potential deal: a client without the mark. */
  has_deal:        boolean;
}

interface Labels { personal_circle?: SavedCircle | null; is_client?: boolean }

const TABS: { group: PeopleGroup; label: string; empty: string }[] = [
  { group: "unsorted", label: "Not sorted", empty: "Everyone is sorted." },
  { group: "family",   label: "Family",     empty: "No family yet." },
  { group: "friend",   label: "Friends",    empty: "No friends yet." },
  { group: "client",   label: "Clients",    empty: "No clients yet." },
  { group: "known",    label: "People I know", empty: "Nobody here yet." },
];

/** The button that takes someone off the list on screen. */
const TAKE_OFF: Record<Exclude<PeopleGroup, "unsorted">, { button: string; labels: Labels; words: string }> = {
  family: { button: "Not family",   labels: { personal_circle: null }, words: "no longer marked as family" },
  friend: { button: "Not a friend", labels: { personal_circle: null }, words: "no longer marked as friends" },
  client: { button: "Not a client", labels: { is_client: false },      words: "no longer marked as clients" },
  known:  { button: "Not sorted",   labels: { personal_circle: null }, words: "back under Not sorted" },
};

async function post(body: object): Promise<{ client_ids: string[]; family_last_names?: string[] } | string> {
  try {
    const res = await fetch("/api/crm/people-groups", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    return res.ok && Array.isArray(data?.client_ids) ? data : data?.error ?? "Not saved. Try again.";
  } catch {
    return "Not saved. Check your connection and try again.";
  }
}

const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

/** People already contacted first, the latest at the top, then everyone else by name. */
function inOrder(a: SortPerson, b: SortPerson): number {
  if (a.last_contact_at && b.last_contact_at) return Date.parse(b.last_contact_at) - Date.parse(a.last_contact_at);
  if (a.last_contact_at || b.last_contact_at) return a.last_contact_at ? -1 : 1;
  return a.name.localeCompare(b.name);
}

export function SortPeopleContent({ initialPeople, initialLastNames, loadFailed }: {
  initialPeople:    SortPerson[];
  initialLastNames: string[];
  loadFailed:       boolean;
}) {
  const [all,       setAll]       = useState(initialPeople);
  const [lastNames, setLastNames] = useState(initialLastNames);
  const [newName,   setNewName]   = useState("");
  const [tab,       setTab]       = useState<PeopleGroup>("unsorted");
  const [query,     setQuery]     = useState("");
  const [picked,    setPicked]    = useState<ReadonlySet<string>>(new Set());
  const [saving,    setSaving]    = useState(false);

  const counts = useMemo(() => {
    const n: Record<PeopleGroup, number> = { unsorted: 0, family: 0, friend: 0, client: 0, known: 0 };
    for (const p of all) for (const g of groupsOf(p, p.has_deal)) n[g] += 1;
    return n;
  }, [all]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all
      .filter((p) => groupsOf(p, p.has_deal).includes(tab) && (!q || p.name.toLowerCase().includes(q)))
      .sort(inOrder);
  }, [all, tab, query]);

  // Only ticks on screen count: a search or a tab never labels someone out of sight.
  const chosen = shown.filter((p) => picked.has(p.id));

  const apply = useCallback((ids: readonly string[], labels: Labels) => {
    const set = new Set(ids);
    setAll((prev) => prev.map((p) => (set.has(p.id) ? { ...p, ...labels } : p)));
  }, []);

  /** Puts each person back to the labels they had. */
  const undo = useCallback(async (before: SortPerson[]) => {
    const byLabels = new Map<string, SortPerson[]>();
    for (const p of before) {
      const key = `${p.personal_circle}|${p.is_client}`;
      byLabels.set(key, [...(byLabels.get(key) ?? []), p]);
    }
    for (const group of byLabels.values()) {
      const labels = { personal_circle: group[0].personal_circle, is_client: group[0].is_client };
      const res = await post({ client_ids: group.map((p) => p.id), ...labels });
      if (typeof res === "string") { toast.error(res); return; }
      apply(res.client_ids, labels);
    }
    toast("Put back.");
  }, [apply]);

  const label = useCallback(async (before: SortPerson[], labels: Labels, words: string) => {
    if (before.length === 0) return;
    setSaving(true);
    const res = await post({ client_ids: before.map((p) => p.id), ...labels });
    setSaving(false);
    if (typeof res === "string") { toast.error(res); return; }
    apply(res.client_ids, labels);
    setPicked(new Set());
    toast.success(`${people(res.client_ids.length)} ${words}.`, { action: { label: "Undo", onClick: () => void undo(before) } });
  }, [apply, undo]);

  const saveNames = useCallback(async (names: string[]) => {
    setSaving(true);
    const res = await post({ family_last_names: names });
    setSaving(false);
    if (typeof res === "string") { toast.error(res); return; }
    setLastNames(res.family_last_names ?? names);
    setNewName("");
    apply(res.client_ids, { personal_circle: "family" });
    if (res.client_ids.length > 0) toast.success(`${people(res.client_ids.length)} marked as family.`);
  }, [apply]);

  const allPicked = shown.length > 0 && chosen.length === shown.length;
  const toggle = (id: string) => setPicked((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <div className="mx-auto max-w-3xl space-y-5 pb-44">
      <div className="space-y-2">
        <Link href="/crm" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-3 w-3" /> Clients
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Sort your people</h1>
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          <li>Family and friends come up for a hello once every three months, two names a day at most.</li>
          <li>Clients come up only when there is a reason on record.</li>
          <li>Someone can be both. Use Family + client or Friend + client.</li>
          <li>Someone I know is for everyone else you&apos;ve met. They get no check-ins and no messages.</li>
          <li>Anyone not sorted gets no check-ins. You can stop and come back any time.</li>
        </ul>
      </div>

      <div className="space-y-2 rounded-xl border bg-card p-4">
        <p className="text-sm font-medium">Family last names</p>
        <p className="text-xs text-muted-foreground">Everyone with one of these last names is marked as family, new people too.</p>
        <div className="flex flex-wrap items-center gap-2">
          {lastNames.map((name) => (
            <span key={name} className="inline-flex items-center gap-1 rounded-full border bg-muted/40 py-0.5 pl-2.5 pr-1 text-xs">
              {name}
              <button
                type="button" disabled={saving} aria-label={`Remove ${name}`}
                className="rounded-full p-0.5 text-muted-foreground hover:text-foreground"
                onClick={() => void saveNames(lastNames.filter((n) => n !== name))}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); if (newName.trim()) void saveNames([...lastNames, newName]); }}>
            <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Add a last name" maxLength={60} className="h-8 w-40 text-xs" />
            <Button type="submit" size="sm" variant="outline" className="h-8" disabled={saving || !newName.trim()}>Add</Button>
          </form>
        </div>
      </div>

      <div className="flex flex-wrap gap-1 rounded-lg bg-muted/40 p-1 ring-1 ring-border/40">
        {TABS.map((t) => (
          <button
            key={t.group} type="button" aria-pressed={tab === t.group}
            onClick={() => { setTab(t.group); setPicked(new Set()); }}
            className={cn(
              "rounded-md px-3 py-1 text-xs font-semibold transition-colors",
              tab === t.group ? "bg-background text-foreground shadow-sm ring-1 ring-border/50" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label} <span className="font-normal text-muted-foreground">{counts[t.group]}</span>
          </button>
        ))}
      </div>

      <div className="flex items-center gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search a name" className="h-9 pl-8" aria-label="Search a name" />
        </div>
        <Button
          type="button" variant="ghost" size="sm" disabled={shown.length === 0}
          onClick={() => setPicked(allPicked ? new Set() : new Set(shown.map((p) => p.id)))}
        >
          {allPicked ? "Clear all" : "Select all"}
        </Button>
      </div>

      {shown.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          {loadFailed ? "Your people didn't load. Refresh the page." : query.trim() ? "No one here by that name." : TABS.find((t) => t.group === tab)?.empty}
        </p>
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {shown.map((p) => {
            const on = picked.has(p.id);
            const circle = circleOf(p);
            return (
              <li key={p.id}>
                <button
                  type="button" role="checkbox" aria-checked={on} aria-label={p.name} onClick={() => toggle(p.id)}
                  className={cn("flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-muted/40", on && "bg-primary/5")}
                >
                  <span className={cn("flex h-4 w-4 shrink-0 items-center justify-center rounded border", on ? "border-primary bg-primary text-primary-foreground" : "border-input")}>
                    {on && <Check className="h-3 w-3" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{p.name}</span>
                    <span className="block text-xs text-muted-foreground">
                      {p.last_contact_at ? `Last contact ${relativeDate(p.last_contact_at)}` : "No contact logged"}
                    </span>
                  </span>
                  {circle && <Tag>{CIRCLE_LABELS[circle]}</Tag>}
                  {isClientPerson(p, p.has_deal) && <Tag>Client</Tag>}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {chosen.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-40 border-t bg-background/95 p-3 pb-20 backdrop-blur xl:pb-3">
          <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-center gap-2">
            <span className="mr-1 text-sm font-medium">{people(chosen.length)}</span>
            <Button size="sm" disabled={saving} onClick={() => void label(chosen, { personal_circle: "family" }, "marked as family")}>Family</Button>
            <Button size="sm" disabled={saving} onClick={() => void label(chosen, { personal_circle: "friend" }, chosen.length === 1 ? "marked as a friend" : "marked as friends")}>Friend</Button>
            <Button size="sm" disabled={saving} onClick={() => void label(chosen, { is_client: true }, chosen.length === 1 ? "marked as a client" : "marked as clients")}>Client</Button>
            <Button size="sm" variant="outline" disabled={saving} onClick={() => void label(chosen, { personal_circle: "family", is_client: true }, "marked as family and client")}>Family + client</Button>
            <Button size="sm" variant="outline" disabled={saving} onClick={() => void label(chosen, { personal_circle: "friend", is_client: true }, "marked as friend and client")}>Friend + client</Button>
            {tab !== "known" && (
              <Button size="sm" variant="outline" disabled={saving} onClick={() => void label(chosen, { personal_circle: ACQUAINTANCE, is_client: false }, "marked as someone you know")}>Someone I know</Button>
            )}
            {tab !== "unsorted" && (
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => void label(chosen, TAKE_OFF[tab].labels, TAKE_OFF[tab].words)}>
                {TAKE_OFF[tab].button}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Tag({ children }: { children: React.ReactNode }) {
  return <span className="shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold text-muted-foreground">{children}</span>;
}
