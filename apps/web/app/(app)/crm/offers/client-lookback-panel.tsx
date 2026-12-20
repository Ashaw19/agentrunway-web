"use client";

/**
 * The client profile's "Look back" tab: how Andrew did as this client's
 * agent. Every figure comes from loadClientLookback
 * (packages/core/lib/client-lookback-loader.ts) and the look-back engine; a
 * figure the engine can't know reads "Not known yet", never 0.
 */

import { useEffect, useMemo, useState } from "react";
import { History, Home, KeyRound, Loader2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { CRM_SECTION_CARD, CRM_SECTION_HEADER, CRM_SECTION_ICON_CHIP } from "@/components/cockpit-ui";
import { loadClientLookback, type ClientLookback } from "@agent-runway/core/lib/client-lookback-loader";
import type { BuyerLookback, OfferStats, SellerLookback } from "@agent-runway/core/engines/client-lookback-engine";
import { localISODate } from "@agent-runway/core/lib/local-date";
import {
  conditionLabel,
  fmtDay,
  fmtDays,
  fmtMoney,
  fmtMoneyChange,
  fmtNumber,
  fmtPct,
  gapToWinningLine,
  lostReasonLabel,
  multipleOfferLine,
  winRateLine,
} from "./offer-display";

export function Line({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <li className="flex items-baseline justify-between gap-3 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-medium tabular-nums text-foreground">{value}</span>
    </li>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{title}</p>
      <ul className="space-y-0.5">{children}</ul>
    </div>
  );
}

function InProgress({ finished }: { finished: boolean }) {
  if (finished) return null;
  return <p className="text-[11px] text-amber-700 dark:text-amber-400">Still in progress: figures so far.</p>;
}

/** Why offers lost, and what fell through, as point form. */
export function OfferBreakdown({ stats }: { stats: OfferStats }) {
  return (
    <>
      {stats.lost > 0 && (
        <Group title="Why offers lost">
          {stats.lostReasons.map((r) => (
            <Line key={r.reason} label={lostReasonLabel(r.reason)} value={r.count} />
          ))}
        </Group>
      )}
      {stats.collapsed > 0 && (
        <Group title="Fell through">
          {stats.collapsedByCondition.map((c) => (
            <Line key={c.condition} label={conditionLabel(c.condition)} value={c.count} />
          ))}
        </Group>
      )}
    </>
  );
}

function BuyerCard({ b }: { b: BuyerLookback }) {
  const s = b.offers;
  return (
    <div className={CRM_SECTION_CARD}>
      <h3 className={CRM_SECTION_HEADER}>
        <div className={CRM_SECTION_ICON_CHIP}><KeyRound className="h-3 w-3" /></div>
        As their buyer agent
      </h3>
      <InProgress finished={b.finished} />
      <Group title="Dates">
        <Line label="First contact" value={fmtDay(b.firstContact)} />
        <Line label="First showing" value={fmtDay(b.firstShowing)} />
        <Line label="First offer" value={fmtDay(b.firstOffer)} />
        <Line label="Accepted offer" value={fmtDay(b.acceptedOffer)} />
        <Line label="Closed" value={fmtDay(b.closed)} />
      </Group>
      <Group title="Days from first contact">
        <Line label="To first showing" value={fmtDays(b.daysToFirstShowing)} />
        <Line label="To first offer" value={fmtDays(b.daysToFirstOffer)} />
        <Line label="To accepted offer" value={fmtDays(b.daysToAcceptedOffer)} />
        <Line label="To closing" value={fmtDays(b.daysToClose)} />
      </Group>
      <Group title="Showings and offers">
        <Line label="Homes shown" value={b.showings} />
        <Line label="Homes shown per offer" value={fmtNumber(b.showingsPerOffer)} />
        <Line label="Offers written" value={s.written} />
        <Line label="Won" value={s.accepted} />
        <Line label="Lost" value={s.lost} />
        <Line label="Withdrawn" value={s.withdrawn} />
        <Line label="Still open" value={s.open} />
        <Line label="Win rate" value={winRateLine(s)} />
        <Line label="Average offer against list price" value={fmtPct(s.avgOfferToListPct)} />
        {s.lost > 0 && <Line label="Gap to the winning price" value={gapToWinningLine(s.avgGapToWinningPct)} />}
        <Line label="Multiple-offer situations" value={multipleOfferLine(s)} />
        <Line label="Fell through" value={s.collapsed} />
      </Group>
      <OfferBreakdown stats={s} />
    </div>
  );
}

function SellerCard({ address, s }: { address: string | null; s: SellerLookback }) {
  return (
    <div className={CRM_SECTION_CARD}>
      <h3 className={CRM_SECTION_HEADER}>
        <div className={CRM_SECTION_ICON_CHIP}><Home className="h-3 w-3" /></div>
        <span className="truncate">Listing{address ? `: ${address}` : ""}</span>
      </h3>
      <InProgress finished={s.finished} />
      <Group title="Dates">
        <Line label="Listed" value={fmtDay(s.listed)} />
        <Line label="Accepted offer" value={fmtDay(s.acceptedOffer)} />
        <Line label="Closed" value={fmtDay(s.closed)} />
        <Line label="Days on market" value={fmtDays(s.daysOnMarket, s.stillForSale)} />
      </Group>
      <Group title="Showings and offers">
        <Line label="Showings" value={s.showingsWithStrongInterest > 0 ? `${s.showings} (${s.showingsWithStrongInterest} with strong interest)` : s.showings} />
        <Line label="Offers received" value={s.offersReceived} />
        <Line label="Multiple-offer situations" value={s.multipleOfferSituations} />
      </Group>
      <Group title="Price">
        <Line label="First list price" value={fmtMoney(s.firstListPrice)} />
        <Line label="Final list price" value={fmtMoney(s.finalListPrice)} />
        <Line label="Sale price" value={fmtMoney(s.salePrice)} />
        <Line label="Sale against final list price" value={fmtPct(s.saleToListPct)} />
        <Line label="Sale against first list price" value={fmtPct(s.saleToFirstListPct)} />
        <Line label="Price changes" value={s.priceChanges} />
        {s.priceChanges > 0 && <Line label="Total change" value={fmtMoneyChange(s.totalPriceChange)} />}
      </Group>
      <OfferBreakdown stats={s.offers} />
    </div>
  );
}

export function ClientLookbackPanel({ clientId, userId }: { clientId: string; userId: string }) {
  const supabase = useMemo(() => createClient(), []);
  const [data, setData] = useState<ClientLookback | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // The parent mounts this per client and per visit to the tab, so it starts empty.
    let live = true;
    loadClientLookback(supabase, userId, clientId, localISODate())
      .then((d) => { if (live) setData(d); })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : "Couldn't load the look-back."); });
    return () => { live = false; };
  }, [supabase, userId, clientId]);

  if (error) return <p className="text-xs text-red-600 dark:text-red-400">{error}</p>;
  if (!data) {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading the look-back
      </div>
    );
  }

  if (!data.buyer && data.sellers.length === 0) {
    return (
      <div className={CRM_SECTION_CARD}>
        <h3 className={CRM_SECTION_HEADER}>
          <div className={CRM_SECTION_ICON_CHIP}><History className="h-3 w-3" /></div>
          Look back
        </h3>
        <p className="text-xs text-muted-foreground">
          The look-back fills in as you log this client&apos;s offers and showings on the Deals tab.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {data.buyer && <BuyerCard b={data.buyer} />}
      {data.sellers.map((s) => (
        <SellerCard key={s.listingId ?? "no-listing"} address={s.propertyAddress} s={s.lookback} />
      ))}
    </div>
  );
}
