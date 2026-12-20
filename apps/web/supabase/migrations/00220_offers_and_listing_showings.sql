-- 00220: offers, listing showings and listing price changes.
--
-- WHY. Marking a potential deal lost ends the whole client. A buyer who loses
-- two offers and wins the third is one potential deal that ends closed, so the
-- lost offers were never recorded. Andrew asked (2026-12-20) for each offer to
-- be recorded, won or lost, on both sides, and for a look-back of his work for
-- each client when they're done. Spec:
-- docs/superpowers/specs/2026-12-20-offer-tracking-design.md
--
-- offers               one row per offer. side 'buyer' = an offer Andrew wrote
--                      for his buyer; side 'listing' = an offer received on his
--                      listing.
-- listing_showings     a showing of Andrew's listing by another agent.
-- listing_price_changes each change to a listing's asking price.
--
-- Also: property_showings.user_id gets DEFAULT auth.uid(). The web Showings
-- form inserts without user_id and the column is NOT NULL with no default.
--
-- Writers: packages/core/lib/offer-writers.ts. Figures: the client look-back
-- engine (packages/core/engines/client-lookback-engine.ts), never typed.

-- ── offers ──────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.offers (
  id                      uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 uuid          NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  side                    text          NOT NULL CHECK (side IN ('buyer', 'listing')),
  client_id               uuid          NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  pipeline_deal_id        uuid          NULL REFERENCES public.pipeline_deals(id) ON DELETE SET NULL,
  listing_appointment_id  uuid          NULL REFERENCES public.listing_appointments(id) ON DELETE SET NULL,
  transaction_id          uuid          NULL REFERENCES public.transactions(id) ON DELETE SET NULL,
  property_address        text          NOT NULL DEFAULT '',
  list_price              numeric(14,2) NULL CHECK (list_price IS NULL OR (list_price >= 0 AND list_price <= 100000000)),
  offer_price             numeric(14,2) NULL CHECK (offer_price IS NULL OR (offer_price >= 0 AND offer_price <= 100000000)),
  escalation_cap          numeric(14,2) NULL CHECK (escalation_cap IS NULL OR (escalation_cap >= 0 AND escalation_cap <= 100000000)),
  offer_date              date          NOT NULL DEFAULT CURRENT_DATE,
  competing_offers        integer       NULL CHECK (competing_offers IS NULL OR (competing_offers >= 0 AND competing_offers <= 100)),
  conditions              text[]        NOT NULL DEFAULT '{}',
  other_party             text          NULL,
  result                  text          NOT NULL DEFAULT 'pending'
                            CHECK (result IN ('pending', 'countered', 'accepted', 'lost', 'withdrawn')),
  result_date             date          NULL,
  lost_reason             text          NULL
                            CHECK (lost_reason IS NULL OR lost_reason IN
                              ('price', 'terms', 'conditions', 'competing_offer', 'seller_declined', 'other')),
  winning_price           numeric(14,2) NULL CHECK (winning_price IS NULL OR (winning_price >= 0 AND winning_price <= 100000000)),
  collapsed_on            date          NULL,
  collapse_condition      text          NULL,
  notes                   text          NOT NULL DEFAULT '',
  created_at              timestamptz   NOT NULL DEFAULT now(),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  CONSTRAINT offers_lost_reason_only_when_lost
    CHECK (lost_reason IS NULL OR result = 'lost'),
  CONSTRAINT offers_collapse_only_when_accepted
    CHECK ((collapsed_on IS NULL AND collapse_condition IS NULL) OR result = 'accepted'),
  CONSTRAINT offers_collapse_condition_values
    CHECK (collapse_condition IS NULL OR collapse_condition IN (
      'inspection', 'financing', 'insurance', 'appraisal', 'water', 'septic', 'wett',
      'radon', 'condo_documents', 'survey', 'lawyer_review', 'sale_of_buyer_property', 'other')),
  CONSTRAINT offers_condition_values
    CHECK (conditions <@ ARRAY[
      'inspection', 'financing', 'insurance', 'appraisal', 'water', 'septic', 'wett',
      'radon', 'condo_documents', 'survey', 'lawyer_review', 'sale_of_buyer_property', 'other']::text[])
);

CREATE INDEX IF NOT EXISTS offers_user_date_idx       ON public.offers (user_id, offer_date DESC);
CREATE INDEX IF NOT EXISTS offers_client_idx          ON public.offers (client_id);
CREATE INDEX IF NOT EXISTS offers_pipeline_deal_idx   ON public.offers (pipeline_deal_id);
CREATE INDEX IF NOT EXISTS offers_listing_idx         ON public.offers (listing_appointment_id);
CREATE INDEX IF NOT EXISTS offers_transaction_idx     ON public.offers (transaction_id);

CREATE TRIGGER offers_updated_at
  BEFORE UPDATE ON public.offers
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.offers ENABLE ROW LEVEL SECURITY;

CREATE POLICY "offers_select_own" ON public.offers
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

CREATE POLICY "offers_insert_own" ON public.offers
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (select auth.uid())
    AND (client_id IS NULL OR EXISTS (
          SELECT 1 FROM public.clients c WHERE c.id = client_id AND c.user_id = (select auth.uid())))
    AND (pipeline_deal_id IS NULL OR EXISTS (
          SELECT 1 FROM public.pipeline_deals p WHERE p.id = pipeline_deal_id AND p.user_id = (select auth.uid())))
    AND (listing_appointment_id IS NULL OR EXISTS (
          SELECT 1 FROM public.listing_appointments l WHERE l.id = listing_appointment_id AND l.user_id = (select auth.uid())))
    AND (transaction_id IS NULL OR EXISTS (
          SELECT 1 FROM public.transactions t WHERE t.id = transaction_id AND t.user_id = (select auth.uid())))
  );

CREATE POLICY "offers_update_own" ON public.offers
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()))
  WITH CHECK (
    user_id = (select auth.uid())
    AND (client_id IS NULL OR EXISTS (
          SELECT 1 FROM public.clients c WHERE c.id = client_id AND c.user_id = (select auth.uid())))
    AND (pipeline_deal_id IS NULL OR EXISTS (
          SELECT 1 FROM public.pipeline_deals p WHERE p.id = pipeline_deal_id AND p.user_id = (select auth.uid())))
    AND (listing_appointment_id IS NULL OR EXISTS (
          SELECT 1 FROM public.listing_appointments l WHERE l.id = listing_appointment_id AND l.user_id = (select auth.uid())))
    AND (transaction_id IS NULL OR EXISTS (
          SELECT 1 FROM public.transactions t WHERE t.id = transaction_id AND t.user_id = (select auth.uid())))
  );

CREATE POLICY "offers_delete_own" ON public.offers
  FOR DELETE TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.offers FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.offers TO authenticated, service_role;

-- ── listing_showings ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.listing_showings (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 uuid        NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  client_id               uuid        NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  listing_appointment_id  uuid        NULL REFERENCES public.listing_appointments(id) ON DELETE SET NULL,
  showing_date            date        NOT NULL DEFAULT CURRENT_DATE,
  showing_agent           text        NULL,
  brokerage               text        NULL,
  feedback                text        NOT NULL DEFAULT '',
  interest                text        NULL CHECK (interest IS NULL OR interest IN ('none', 'some', 'strong')),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS listing_showings_user_date_idx ON public.listing_showings (user_id, showing_date DESC);
CREATE INDEX IF NOT EXISTS listing_showings_client_idx    ON public.listing_showings (client_id);
CREATE INDEX IF NOT EXISTS listing_showings_listing_idx   ON public.listing_showings (listing_appointment_id);

CREATE TRIGGER listing_showings_updated_at
  BEFORE UPDATE ON public.listing_showings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.listing_showings ENABLE ROW LEVEL SECURITY;

CREATE POLICY "listing_showings_select_own" ON public.listing_showings
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

CREATE POLICY "listing_showings_insert_own" ON public.listing_showings
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (select auth.uid())
    AND (client_id IS NULL OR EXISTS (
          SELECT 1 FROM public.clients c WHERE c.id = client_id AND c.user_id = (select auth.uid())))
    AND (listing_appointment_id IS NULL OR EXISTS (
          SELECT 1 FROM public.listing_appointments l WHERE l.id = listing_appointment_id AND l.user_id = (select auth.uid())))
  );

CREATE POLICY "listing_showings_update_own" ON public.listing_showings
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()))
  WITH CHECK (
    user_id = (select auth.uid())
    AND (client_id IS NULL OR EXISTS (
          SELECT 1 FROM public.clients c WHERE c.id = client_id AND c.user_id = (select auth.uid())))
    AND (listing_appointment_id IS NULL OR EXISTS (
          SELECT 1 FROM public.listing_appointments l WHERE l.id = listing_appointment_id AND l.user_id = (select auth.uid())))
  );

CREATE POLICY "listing_showings_delete_own" ON public.listing_showings
  FOR DELETE TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.listing_showings FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.listing_showings TO authenticated, service_role;

-- ── listing_price_changes ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.listing_price_changes (
  id                      uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 uuid          NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  client_id               uuid          NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  listing_appointment_id  uuid          NULL REFERENCES public.listing_appointments(id) ON DELETE CASCADE,
  changed_on              date          NOT NULL DEFAULT CURRENT_DATE,
  old_price               numeric(14,2) NULL CHECK (old_price IS NULL OR (old_price >= 0 AND old_price <= 100000000)),
  new_price               numeric(14,2) NOT NULL CHECK (new_price >= 0 AND new_price <= 100000000),
  notes                   text          NOT NULL DEFAULT '',
  created_at              timestamptz   NOT NULL DEFAULT now(),
  updated_at              timestamptz   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS listing_price_changes_listing_idx ON public.listing_price_changes (listing_appointment_id, changed_on);
CREATE INDEX IF NOT EXISTS listing_price_changes_client_idx  ON public.listing_price_changes (client_id);
CREATE INDEX IF NOT EXISTS listing_price_changes_user_idx    ON public.listing_price_changes (user_id, changed_on DESC);

CREATE TRIGGER listing_price_changes_updated_at
  BEFORE UPDATE ON public.listing_price_changes
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.listing_price_changes ENABLE ROW LEVEL SECURITY;

CREATE POLICY "listing_price_changes_select_own" ON public.listing_price_changes
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

CREATE POLICY "listing_price_changes_insert_own" ON public.listing_price_changes
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (select auth.uid())
    AND (client_id IS NULL OR EXISTS (
          SELECT 1 FROM public.clients c WHERE c.id = client_id AND c.user_id = (select auth.uid())))
    AND (listing_appointment_id IS NULL OR EXISTS (
          SELECT 1 FROM public.listing_appointments l WHERE l.id = listing_appointment_id AND l.user_id = (select auth.uid())))
  );

CREATE POLICY "listing_price_changes_update_own" ON public.listing_price_changes
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()))
  WITH CHECK (
    user_id = (select auth.uid())
    AND (client_id IS NULL OR EXISTS (
          SELECT 1 FROM public.clients c WHERE c.id = client_id AND c.user_id = (select auth.uid())))
    AND (listing_appointment_id IS NULL OR EXISTS (
          SELECT 1 FROM public.listing_appointments l WHERE l.id = listing_appointment_id AND l.user_id = (select auth.uid())))
  );

CREATE POLICY "listing_price_changes_delete_own" ON public.listing_price_changes
  FOR DELETE TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.listing_price_changes FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.listing_price_changes TO authenticated, service_role;

-- ── property_showings.user_id default ───────────────────────────────────────

ALTER TABLE public.property_showings ALTER COLUMN user_id SET DEFAULT auth.uid();
