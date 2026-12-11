"use client";

/**
 * What Agent Runway understood: how recent mail was read, and the flags
 * ("Needs your eye") the deal backfill raised. New mail read by the 5-minute
 * sync changes no contact or deal; Find documents in my email, run on one
 * deal, files that deal's documents and links its people, each change
 * recorded in AI activity. This page writes only a flag's dismissal. Every
 * email-derived string is rendered as plain React text, never as HTML.
 *
 * `api` is a seam for local previews with made-up data. Production callers
 * leave it out and get the real server action.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, MailCheck } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { MorningListCard } from "@/components/assistant/morning-list-card";
import { APP_TIME_ZONE } from "@agent-runway/core/lib/local-date";
import { docTypeLabel } from "@agent-runway/core/lib/deal-documents/checklist";
import { workContactRoleLabel } from "@/lib/work-contacts";
import type { ActionResult } from "@/lib/actions/deal-file-actions";
import { dismissFlag, listMailReview, listOpenFlags } from "@/lib/actions/mail-review-actions";
import {
  confidenceLabel,
  dealLabel,
  factKindLabel,
  flagKindLabel,
  flagView,
  receiptTypeLabel,
  replyStatus,
  senderRoleLabel,
  skipReasonLabel,
  truncateError,
  whoLabel,
  type AssistantFlagItem,
  type MailReviewFilter,
  type MailReviewItem,
} from "@/lib/mail/review-display";

type Api = (filter: MailReviewFilter) => Promise<ActionResult<{ items: MailReviewItem[] }>>;

type FlagApi = {
  list: () => Promise<ActionResult<{ flags: AssistantFlagItem[] }>>;
  dismiss: (id: string) => Promise<ActionResult>;
};

type Tab = "flags" | MailReviewFilter;

const TABS: { id: MailReviewFilter; label: string }[] = [
  { id: "understood", label: "Understood" },
  { id: "skipped", label: "Skipped" },
  { id: "error", label: "Problems" },
];

const EMPTY: Record<string, string> = {
  understood: "Nothing understood yet. New mail shows up here a few minutes after it arrives.",
  skipped: "No skipped mail.",
  error: "No problems.",
};

function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: APP_TIME_ZONE,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
}

function formatDay(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  return new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", year: "numeric", month: "short", day: "numeric" }).format(
    new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))),
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
      <dt className="w-24 shrink-0 text-xs font-medium uppercase tracking-wide text-muted-foreground sm:pt-0.5">
        {label}
      </dt>
      <dd className="min-w-0 flex-1 break-words text-sm">{children}</dd>
    </div>
  );
}

function Quote({ children }: { children: React.ReactNode }) {
  return <p className="mt-0.5 break-words text-xs text-muted-foreground">&ldquo;{children}&rdquo;</p>;
}

function NotSure({ level }: { level: string }) {
  const label = confidenceLabel(level);
  if (!label) return null;
  return (
    <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-xs font-medium text-amber-300">{label}</span>
  );
}

function Understanding({ item }: { item: MailReviewItem }) {
  const u = item.understanding;
  if (!u) return <p className="text-sm text-muted-foreground">No reading was saved for this email.</p>;
  const role = item.names.workContact ? ` (${workContactRoleLabel(item.names.workContact.role)})` : "";
  const nothing =
    u.facts.length === 0 &&
    u.personalDetails.length === 0 &&
    u.documents.length === 0 &&
    !u.receipt &&
    !u.signingNotice &&
    !u.replyOwed;
  return (
    <dl className="space-y-2">
      <Row label="Sender">{senderRoleLabel(u.senderRole)}</Row>
      <Row label="Who">
        {whoLabel(item)}
        {item.names.workContact ? <span className="text-muted-foreground">{role}</span> : null}
        <NotSure level={u.confidence.contact} />
      </Row>
      <Row label="Deal">
        {dealLabel(item)}
        <NotSure level={u.confidence.deal} />
        {u.deal.evidence ? <Quote>{u.deal.evidence}</Quote> : null}
      </Row>
      {u.facts.length > 0 && (
        <Row label="Facts">
          <ul className="space-y-1.5">
            {u.facts.map((f, i) => (
              <li key={i}>
                <span className="font-medium">{factKindLabel(f.kind)}:</span> {f.value}
                <Quote>{f.quote}</Quote>
              </li>
            ))}
          </ul>
        </Row>
      )}
      {u.personalDetails.length > 0 && (
        <Row label="Personal">
          <ul className="space-y-1.5">
            {u.personalDetails.map((p, i) => (
              <li key={i}>
                {p.detail}
                {p.followUpOn ? <span className="text-muted-foreground"> (follow up {formatDay(p.followUpOn)})</span> : null}
                <Quote>{p.quote}</Quote>
              </li>
            ))}
          </ul>
        </Row>
      )}
      {u.documents.length > 0 && (
        <Row label="Documents">
          <ul className="space-y-1">
            {u.documents.map((d, i) => (
              <li key={i} className="break-all">
                {d.attachmentName} <span className="text-muted-foreground">as {docTypeLabel(d.docType)}</span>
              </li>
            ))}
          </ul>
        </Row>
      )}
      {u.signingNotice && (
        <Row label="Signed">
          {u.signingNotice.documentName}
          {u.signingNotice.signedBy.length > 0 ? (
            <span className="text-muted-foreground"> by {u.signingNotice.signedBy.join(", ")}</span>
          ) : null}
        </Row>
      )}
      {u.receipt && (
        <Row label="Receipt">
          {u.receipt.vendor}, {u.receipt.total}
          {u.receipt.hst ? `, HST ${u.receipt.hst}` : ""}
          <span className="text-muted-foreground"> ({receiptTypeLabel(u.receipt.businessOrPersonal)})</span>
          <Quote>{u.receipt.quote}</Quote>
        </Row>
      )}
      {u.replyOwed && (
        <Row label="Reply owed">
          Yes, they are waiting on you.
          {u.draftReply ? (
            <blockquote className="mt-1.5 whitespace-pre-wrap break-words rounded-md border-l-2 border-sky-400/60 bg-muted/40 px-3 py-2 text-sm">
              {u.draftReply}
            </blockquote>
          ) : null}
        </Row>
      )}
      {nothing && <p className="text-sm text-muted-foreground">Nothing to act on in this one.</p>}
    </dl>
  );
}

function Card({ item }: { item: MailReviewItem }) {
  const from = item.fromName ? `${item.fromName}${item.fromAddress ? ` <${item.fromAddress}>` : ""}` : (item.fromAddress ?? "Unknown sender");
  return (
    <li className="rounded-lg border border-border bg-card p-4">
      <div className="flex flex-col gap-0.5">
        <p className="text-xs text-muted-foreground">
          {formatWhen(item.receivedAt)}
          {item.folder === "sent" ? " · Sent by you" : ""}
        </p>
        <p className="break-words text-sm text-muted-foreground">{from}</p>
        <h3 className="break-words text-base font-semibold">{item.subject?.trim() || "(no subject)"}</h3>
      </div>
      <div className="mt-3 border-t border-border pt-3">
        {item.status === "skipped" ? (
          <p className="text-sm text-muted-foreground">Skipped: {skipReasonLabel(item.skipReason)}</p>
        ) : item.status === "error" ? (
          <div className="text-sm">
            <p>Agent Runway couldn&apos;t read this email.</p>
            {item.error ? <p className="mt-1 break-words text-xs text-muted-foreground">{truncateError(item.error)}</p> : null}
          </div>
        ) : (
          <>
            <Understanding item={item} />
            {item.applyFailed ? <p className="mt-2 text-xs text-muted-foreground">Couldn&apos;t act on this email</p> : null}
            <ReplyLine item={item} />
          </>
        )}
      </div>
    </li>
  );
}

function FlagCard({ flag, onDone }: { flag: AssistantFlagItem; onDone: (id: string) => void }) {
  const view = flagView(flag.kind, flag.details);
  return (
    <li className="rounded-lg border border-border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium uppercase tracking-wide text-amber-300">{flagKindLabel(flag.kind)}</p>
          <p className="mt-0.5 break-words text-sm text-muted-foreground">{flag.dealAddress ?? "No deal address"}</p>
          <h3 className="mt-1 break-words text-base font-semibold">{flag.title}</h3>
          {view.lines.map((l, i) => (
            <p key={i} className="mt-0.5 break-words text-sm">
              {l}
            </p>
          ))}
          {view.quote ? <Quote>{view.quote}</Quote> : null}
          <p className="mt-1.5 text-xs text-muted-foreground">{formatWhen(flag.createdAt)}</p>
        </div>
        <button
          type="button"
          onClick={() => onDone(flag.id)}
          className="shrink-0 rounded-md border border-border px-3 py-1.5 text-sm font-medium hover:bg-muted"
        >
          Done
        </button>
      </div>
    </li>
  );
}

const FLAGS_API: FlagApi = { list: listOpenFlags, dismiss: dismissFlag };

export function AssistantContent({ api = listMailReview, flagApi = FLAGS_API }: { api?: Api; flagApi?: FlagApi }) {
  const [tab, setTab] = useState<Tab | null>(null); // null until the flags have loaded
  const [flags, setFlags] = useState<AssistantFlagItem[] | null>(null);
  const [flagsError, setFlagsError] = useState<string | null>(null);
  const [items, setItems] = useState<MailReviewItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef<Tab | null>(null);

  // Flags load first: they decide which tab opens.
  useEffect(() => {
    let live = true;
    void (async () => {
      const r = await flagApi.list();
      if (!live) return;
      if (r.ok) {
        setFlags(r.flags);
        setTab((t) => t ?? (r.flags.length > 0 ? "flags" : "understood"));
      } else {
        setFlagsError(r.error);
        setTab((t) => t ?? "understood");
      }
    })();
    return () => {
      live = false;
    };
  }, [flagApi]);

  const load = useCallback(
    async (f: MailReviewFilter) => {
      latest.current = f;
      setItems(null);
      setError(null);
      const r = await api(f);
      if (latest.current !== f) return; // a newer tab was chosen; drop this response
      if (r.ok) setItems(r.items);
      else setError(r.error);
    },
    [api],
  );

  useEffect(() => {
    if (tab === null) return;
    if (tab === "flags") {
      latest.current = "flags";
      return;
    }
    void load(tab);
  }, [tab, load]);

  const done = useCallback(
    async (id: string) => {
      const before = flags;
      if (!before) return;
      setFlags(before.filter((f) => f.id !== id));
      let ok = false;
      try {
        ok = (await flagApi.dismiss(id)).ok;
      } catch {
        ok = false;
      }
      if (!ok) {
        toast.error("Could not mark that done. Try again.");
        // Put it back in its original place without undoing other dismissals.
        setFlags((cur) => {
          const list = cur ?? [];
          if (list.some((f) => f.id === id)) return list;
          const restored = before.filter((f) => f.id === id || list.some((c) => c.id === f.id));
          return restored;
        });
      }
    },
    [flags, flagApi],
  );

  const flagLabel = flags ? `Needs your eye (${flags.length})` : "Needs your eye";

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 p-4 sm:p-6">
      <header>
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          <MailCheck className="h-6 w-6 text-sky-400" aria-hidden />
          What Agent Runway understood
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Agent Runway reads new mail every few minutes and shows what it would do here; it doesn&apos;t change your
          contacts or deals from new mail yet. On a deal, Find documents in my email files that deal&apos;s documents
          and adds the people involved; every change shows in AI activity.
        </p>
      </header>

      <MorningListCard />

      <div role="tablist" aria-label="Filter" className="flex gap-1 overflow-x-auto border-b border-border">
        {[{ id: "flags" as Tab, label: flagLabel }, ...TABS].map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={cn(
              "-mb-px shrink-0 whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium",
              tab === t.id
                ? "border-sky-400 text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === null ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading
        </p>
      ) : tab === "flags" ? (
        flagsError ? (
          <p className="text-sm text-red-400">{flagsError}</p>
        ) : flags === null ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading
          </p>
        ) : flags.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing needs your eye.</p>
        ) : (
          <ul className="space-y-3">
            {flags.map((f) => (
              <FlagCard key={f.id} flag={f} onDone={done} />
            ))}
          </ul>
        )
      ) : error ? (
        <p className="text-sm text-red-400">{error}</p>
      ) : items === null ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading
        </p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{EMPTY[tab]}</p>
      ) : (
        <ul className="space-y-3">
          {items.map((it) => (
            <Card key={it.id} item={it} />
          ))}
        </ul>
      )}
    </div>
  );
}

function ReplyLine({ item }: { item: MailReviewItem }) {
  const status = replyStatus(item);
  if (!status) return null;
  return (
    <p className="mt-2 text-xs text-muted-foreground">
      {status.kind === "replied" ? (
        "Replied"
      ) : status.href ? (
        <a href={status.href} target="_blank" rel="noopener" className="underline">
          Reply drafted
        </a>
      ) : (
        "Reply drafted"
      )}
    </p>
  );
}
