/**
 * Offers on the phone's client profile (phone = capture, glance, respond):
 *
 *   ClientOffersSection  the newest offers (5, then See All), Log an Offer,
 *                        Log a Showing for a client with a listing, and a
 *                        short look-back card. Everything is read through
 *                        core's loadClientLookback, the same loader and
 *                        engine as the website; no figure is worked out here.
 *   ClientOfferPanel     the form for what was tapped, shown in place of the
 *                        profile inside the same sheet (iOS shows one sheet
 *                        at a time).
 *
 * The full look-back and the totals by year stay on the website.
 */
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { loadClientLookback, type ClientLookback } from "@agent-runway/core/lib/client-lookback-loader";
import { localISODate } from "@agent-runway/core/lib/local-date";
import type { OfferWriteOutcome } from "@agent-runway/core/lib/offer-writers";
import type { Offer, OfferSide } from "@agent-runway/core/types/database";
import { signedInUserId } from "@/lib/signed-in-user";
import { supabase } from "@/lib/supabase";
import { fmtCurrency, useColors, Radius, Space, Type } from "@/lib/theme";
import {
  buyerDealFor,
  buyerLookbackLines,
  defaultOfferSide,
  latestListing,
  OFFERS_SHOWN,
  offersToShow,
  sellerLookbackLines,
  type LookbackLine,
} from "@/lib/offers-view";
import { useDataStore } from "@/stores/data-store";
import { useOfflineQueueStore } from "@/stores/offline-queue";
import { useToastStore } from "@/stores/toast-store";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { OfferForm } from "./OfferForm";
import { OfferDetail } from "./OfferDetail";
import { ListingShowingForm } from "./ListingShowingForm";
import { shortDay, useResultColor } from "./parts";

/** What was tapped in the Offers section. */
export type OfferMode =
  | { kind: "new"; side: OfferSide; buyerDealId: string | null; listing: { id: string; address: string | null } | null }
  | { kind: "open"; offer: Offer }
  | { kind: "showing"; listing: { id: string; address: string | null } };

/** The sheet title for a mode. */
export function offerModeTitleKey(mode: OfferMode): string {
  return mode.kind === "new" ? "offers.form.title" : mode.kind === "open" ? "offers.detail.title" : "offers.showing.title";
}

type Loaded = { status: "loading" } | { status: "failed" } | { status: "ready"; data: ClientLookback };

export function ClientOffersSection({ clientId, onOpen }: { clientId: string; onOpen: (mode: OfferMode) => void }) {
  const c = useColors();
  const { t, i18n } = useTranslation("clients");
  const resultColor = useResultColor();
  const pipeline = useDataStore((s) => s.pipeline);
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const userId = await signedInUserId();
        if (!userId) throw new Error("signed out");
        const data = await loadClientLookback(supabase, userId, clientId, localISODate());
        if (!cancelled) setLoaded({ status: "ready", data });
      } catch {
        if (!cancelled) setLoaded({ status: "failed" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clientId]);

  const buyerDealId = useMemo(
    () => buyerDealFor(pipeline, clientId, (id) => useOfflineQueueStore.getState().isRowWaiting(id)),
    [pipeline, clientId],
  );
  const data = loaded.status === "ready" ? loaded.data : null;
  const listing = data ? latestListing(data.sellers) : null;
  const { shown, more } = offersToShow(data?.offers ?? [], showAll);
  const pct = (n: number) => new Intl.NumberFormat(i18n.language || "en-CA", { maximumFractionDigits: 1 }).format(n);
  const lineText = (line: LookbackLine) =>
    t(`offers.lookback.${line.key}`, "pct" in line.values ? { ...line.values, pct: pct(line.values.pct) } : line.values);

  return (
    <View style={{ marginTop: Space.xl, gap: Space.md }}>
      <Text style={[Type.label, { color: c.textMuted }]}>{t("offers.title")}</Text>

      {loaded.status === "loading" ? (
        <View style={{ alignItems: "center", paddingVertical: Space.lg }}>
          <ActivityIndicator size="small" color={c.primary} />
        </View>
      ) : loaded.status === "failed" ? (
        <Text style={[Type.body, { color: c.textDim }]}>{t("offers.loadFailed")}</Text>
      ) : shown.length === 0 ? (
        <Text style={[Type.body, { color: c.textDim }]}>{t("offers.none")}</Text>
      ) : (
        <View style={{ gap: Space.sm }}>
          {shown.map((o) => {
            const collapsed = !!o.collapsed_on;
            return (
              <Pressable
                key={o.id}
                onPress={() => onOpen({ kind: "open", offer: o })}
                accessibilityRole="button"
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: Space.sm,
                  padding: Space.md,
                  borderRadius: Radius.md,
                  borderWidth: 1,
                  borderColor: c.cardBorder,
                  backgroundColor: c.card,
                  opacity: pressed ? 0.7 : 1,
                })}
              >
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={[Type.caption, { color: c.text }]} numberOfLines={1}>
                    {o.property_address}
                  </Text>
                  <Text style={[Type.micro, { color: c.textDim }]}>
                    {o.offer_price != null ? `${fmtCurrency(Number(o.offer_price))} · ` : ""}
                    {shortDay(o.offer_date, i18n.language)} · {t(`offers.sides.${o.side}`)}
                  </Text>
                </View>
                <Badge
                  label={collapsed ? t("offers.fellThroughBadge") : t(`offers.results.${o.result}`)}
                  color={resultColor(o.result, collapsed)}
                  size="sm"
                />
              </Pressable>
            );
          })}
          {(more > 0 || (showAll && shown.length > OFFERS_SHOWN)) && (
            <Pressable onPress={() => setShowAll((s) => !s)} accessibilityRole="button" hitSlop={8}>
              <Text style={[Type.caption, { color: c.primary, fontWeight: "700" }]}>
                {more > 0 ? t("offers.seeAll", { n: more }) : t("offers.showFewer")}
              </Text>
            </Pressable>
          )}
        </View>
      )}

      {loaded.status === "ready" && (
        <View style={{ gap: Space.sm }}>
          <Button
            label={t("offers.logOffer")}
            variant="secondary"
            icon="document-text-outline"
            onPress={() => onOpen({ kind: "new", side: defaultOfferSide(buyerDealId, listing?.id ?? null), buyerDealId, listing })}
          />
          {listing && (
            <Button label={t("offers.logShowing")} variant="secondary" icon="home-outline" onPress={() => onOpen({ kind: "showing", listing })} />
          )}
        </View>
      )}

      {data && (data.buyer || data.sellers.length > 0) && (
        <View style={{ gap: Space.sm, padding: Space.md, borderRadius: Radius.md, borderWidth: 1, borderColor: c.cardBorder, backgroundColor: c.card }}>
          <Text style={[Type.label, { color: c.textMuted }]}>{t("offers.lookback.title")}</Text>
          {data.buyer && (
            <View style={{ gap: 2 }}>
              <Text style={[Type.bodyBold, { color: c.text }]}>{t("offers.lookback.buyer")}</Text>
              {buyerLookbackLines(data.buyer).map((line) => (
                <Text key={line.key} style={[Type.caption, { color: c.textSecondary }]}>{lineText(line)}</Text>
              ))}
            </View>
          )}
          {data.sellers.map((s, i) => (
            <View key={s.listingId ?? `listing-${i}`} style={{ gap: 2 }}>
              <Text style={[Type.bodyBold, { color: c.text }]}>{t("offers.lookback.seller")}</Text>
              {data.sellers.length > 1 && !!s.propertyAddress && (
                <Text style={[Type.caption, { color: c.textMuted }]} numberOfLines={1}>{s.propertyAddress}</Text>
              )}
              {sellerLookbackLines(s.lookback).map((line) => (
                <Text key={line.key} style={[Type.caption, { color: c.textSecondary }]}>{lineText(line)}</Text>
              ))}
            </View>
          ))}
          <Text style={[Type.micro, { color: c.textDim }]}>{t("offers.lookback.web")}</Text>
        </View>
      )}
    </View>
  );
}

/** The form for what was tapped. `onDone` goes back to the profile, which reads the offers again. */
export function ClientOfferPanel({ clientId, mode, onDone }: { clientId: string; mode: OfferMode; onDone: () => void }) {
  const { t } = useTranslation("clients");
  const toast = (message: string) => useToastStore.getState().show(message, "success");
  const savedMessage = (out: OfferWriteOutcome, plain: string) => {
    if (!out.stageMovedTo) return plain;
    // The buyer's potential deal moved forward: the profile's Deals list reads it again.
    void useDataStore.getState().fetchAll();
    return t("offers.savedWithStage", { stage: t(`offers.stages.${out.stageMovedTo}`, { defaultValue: out.stageMovedTo }) });
  };

  if (mode.kind === "new") {
    return (
      <OfferForm
        clientId={clientId}
        buyerDealId={mode.buyerDealId}
        listing={mode.listing}
        initialSide={mode.side}
        onSaved={(out) => {
          toast(savedMessage(out, t("offers.saved")));
          onDone();
        }}
        onCancel={onDone}
      />
    );
  }
  if (mode.kind === "open") {
    return (
      <OfferDetail
        offer={mode.offer}
        onSaved={(out) => {
          toast(savedMessage(out, t("offers.detail.updated")));
          onDone();
        }}
        onDeleted={() => {
          toast(t("offers.detail.deleted"));
          onDone();
        }}
        onCancel={onDone}
      />
    );
  }
  return (
    <ListingShowingForm
      clientId={clientId}
      listing={mode.listing}
      onSaved={() => {
        toast(t("offers.showing.saved"));
        onDone();
      }}
      onCancel={onDone}
    />
  );
}
