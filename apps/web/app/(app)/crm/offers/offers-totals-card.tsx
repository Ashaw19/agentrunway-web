"use client";

/**
 * CRM Insights: "Offers and finished clients", by year. Figures come from
 * loadLookbackTotals (packages/core/lib/client-lookback-loader.ts) and the
 * look-back engine; nothing is worked out here.
 */

import { useEffect, useMemo, useState } from "react";
import { FileSignature, Loader2 } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { createClient } from "@/lib/supabase/client";
import { loadLookbackTotals } from "@agent-runway/core/lib/client-lookback-loader";
import type { YearTotals } from "@agent-runway/core/engines/client-lookback-engine";
import { localISODate } from "@agent-runway/core/lib/local-date";
import { Line, OfferBreakdown } from "./client-lookback-panel";
import { fmtDays, fmtNumber, fmtPct, multipleOfferLine, winRateLine } from "./offer-display";

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{title}</p>
      <ul className="space-y-0.5">{children}</ul>
    </div>
  );
}

function TopReasons({ t }: { t: YearTotals }) {
  // The engine sorts reasons by count; show the top three.
  const stats = { ...t.buyerOffers, lostReasons: t.buyerOffers.lostReasons.slice(0, 3) };
  return <OfferBreakdown stats={stats} />;
}

export function OffersTotalsCard({ userId }: { userId: string }) {
  const supabase = useMemo(() => createClient(), []);
  const [years, setYears] = useState<YearTotals[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [year, setYear] = useState<number | null>(null);

  useEffect(() => {
    let live = true;
    loadLookbackTotals(supabase, userId, localISODate())
      .then((t) => {
        if (!live) return;
        setYears(t.years);
        setYear(t.years[0]?.year ?? null);
      })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : "Couldn't load the offer totals."); });
    return () => { live = false; };
  }, [supabase, userId]);

  const t = years?.find((y) => y.year === year) ?? null;

  return (
    <Card className="rounded-2xl border shadow-sm">
      <CardHeader className="pb-3">
        <CardTitle className="text-sm font-semibold flex items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <FileSignature className="h-4 w-4 text-slate-500" />
            Offers and finished clients
          </span>
          {years && years.length > 0 && (
            <Select value={String(year ?? "")} onValueChange={(v) => setYear(Number(v))}>
              <SelectTrigger size="sm" className="h-7 w-24 text-xs" aria-label="Year"><SelectValue /></SelectTrigger>
              <SelectContent>
                {years.map((y) => (
                  <SelectItem key={y.year} value={String(y.year)}>{y.year}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="pt-0 space-y-3">
        {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
        {!error && !years && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading
          </div>
        )}
        {years && years.length === 0 && (
          <p className="text-xs text-muted-foreground">
            No offers logged yet. Log offers on a client&apos;s Deals tab, won or lost, and the totals fill in here.
          </p>
        )}
        {t && (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-3">
              <Group title={`Buyer offers written in ${t.year}`}>
                <Line label="Offers" value={t.buyerOffers.written} />
                <Line label="Win rate" value={winRateLine(t.buyerOffers)} />
                <Line label="Multiple-offer situations" value={multipleOfferLine(t.buyerOffers)} />
                <Line label="Fell through" value={t.buyerOffers.collapsed} />
              </Group>
              <TopReasons t={t} />
              <Group title={`Buyers finished in ${t.year}`}>
                <Line label="Buyers" value={t.buyersFinished} />
                <Line label="Average days to an accepted offer" value={fmtDays(t.avgDaysToConvertBuyer)} />
                <Line label="Median days to an accepted offer" value={fmtDays(t.medianDaysToConvertBuyer)} />
                <Line label="Average homes shown per buyer" value={fmtNumber(t.avgShowingsPerBuyer)} />
                <Line label="Average offers per buyer" value={fmtNumber(t.avgOffersPerBuyer)} />
              </Group>
            </div>
            <div className="space-y-3">
              <Group title={`Offers on listings in ${t.year}`}>
                <Line label="Offers received" value={t.listingOffers.written} />
                <Line label="Multiple-offer situations" value={t.listingOffers.multipleOfferCount} />
                <Line label="Accepted, then fell through" value={t.listingOffers.collapsed} />
              </Group>
              <Group title={`Sellers finished in ${t.year}`}>
                <Line label="Sellers" value={t.sellersFinished} />
                <Line label="Average days on market" value={fmtDays(t.avgDaysOnMarket)} />
                <Line label="Median days on market" value={fmtDays(t.medianDaysOnMarket)} />
                <Line label="Average sale against list price" value={fmtPct(t.avgSaleToListPct)} />
                <Line label="Average showings per listing" value={fmtNumber(t.avgShowingsPerListing)} />
              </Group>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
