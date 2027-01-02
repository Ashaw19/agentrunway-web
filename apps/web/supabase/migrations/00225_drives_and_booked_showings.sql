-- 00225: drives the phone noticed, and showings booked by email.
--
-- WHY. Andrew asked (2027-01-02) for the phone to notice when he drives, ask
-- whether the trip was business or personal, and know by itself when he drove
-- to a showing. His showing confirmations come by email from Touchbase with
-- the address, MLS number, date and time; the phone compares where he parked
-- with those.
--
-- booked_showings  one row per showing confirmed by email. Written only by the
--                  mail job (service role), read by the phone.
-- detected_drives  one row per drive the phone noticed. The route is never
--                  sent: only the date, times, km and the two place names. A
--                  personal drive, and one in someone else's car, keeps no
--                  place names (the check below enforces it).
--                  A business drive becomes a mileage_logs row with the SAME
--                  id, so saving twice can't log it twice.
--
-- Writers: packages/core/lib/drive-writers.ts (phone, Flight Crew, Claude) and
-- apps/web/lib/mail/booked-showings.ts (the mail job).

CREATE TABLE IF NOT EXISTS public.booked_showings (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- Civic number and first street word with the start time: the confirmation
  -- and the "thanks for showing" email about one showing share it.
  match_key        text        NOT NULL,
  mail_message_id  uuid        NULL REFERENCES public.mail_messages(id) ON DELETE SET NULL,
  address          text        NOT NULL CHECK (char_length(address) BETWEEN 1 AND 200),
  mls_number       text        NULL,
  starts_at        timestamptz NOT NULL,
  ends_at          timestamptz NOT NULL,
  cancelled        boolean     NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT booked_showings_ends_after_start CHECK (ends_at >= starts_at),
  CONSTRAINT booked_showings_once UNIQUE (user_id, match_key)
);

CREATE INDEX IF NOT EXISTS booked_showings_user_start_idx ON public.booked_showings (user_id, starts_at DESC);
CREATE INDEX IF NOT EXISTS booked_showings_mail_idx ON public.booked_showings (mail_message_id);

CREATE TRIGGER booked_showings_updated_at
  BEFORE UPDATE ON public.booked_showings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.booked_showings ENABLE ROW LEVEL SECURITY;

CREATE POLICY "booked_showings_select_own" ON public.booked_showings
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.booked_showings FROM anon, authenticated;
GRANT SELECT ON public.booked_showings TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.booked_showings TO service_role;

COMMENT ON TABLE public.booked_showings IS
  'Showings confirmed by email (Touchbase). The phone compares where a drive ended with these.';

CREATE TABLE IF NOT EXISTS public.detected_drives (
  id                  uuid         PRIMARY KEY,
  user_id             uuid         NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  started_at          timestamptz  NOT NULL,
  ended_at            timestamptz  NOT NULL,
  km                  numeric(8,1) NOT NULL CHECK (km > 0 AND km <= 5000),
  from_place          text         NULL CHECK (from_place IS NULL OR char_length(from_place) <= 200),
  to_place            text         NULL CHECK (to_place IS NULL OR char_length(to_place) <= 200),
  status              text         NOT NULL DEFAULT 'waiting'
                        CHECK (status IN ('waiting', 'business', 'personal', 'not_my_car')),
  booked_showing_id   uuid         NULL REFERENCES public.booked_showings(id) ON DELETE SET NULL,
  created_at          timestamptz  NOT NULL DEFAULT now(),
  updated_at          timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT detected_drives_ends_after_start CHECK (ended_at >= started_at),
  CONSTRAINT detected_drives_private_keep_no_places
    CHECK (status NOT IN ('personal', 'not_my_car')
           OR (from_place IS NULL AND to_place IS NULL AND booked_showing_id IS NULL))
);

CREATE INDEX IF NOT EXISTS detected_drives_user_start_idx ON public.detected_drives (user_id, started_at DESC);
CREATE INDEX IF NOT EXISTS detected_drives_waiting_idx ON public.detected_drives (user_id) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS detected_drives_showing_idx ON public.detected_drives (booked_showing_id);

CREATE TRIGGER detected_drives_updated_at
  BEFORE UPDATE ON public.detected_drives
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.detected_drives ENABLE ROW LEVEL SECURITY;

CREATE POLICY "detected_drives_select_own" ON public.detected_drives
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

CREATE POLICY "detected_drives_insert_own" ON public.detected_drives
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (select auth.uid())
    AND (booked_showing_id IS NULL OR EXISTS (
          SELECT 1 FROM public.booked_showings b WHERE b.id = booked_showing_id AND b.user_id = (select auth.uid())))
  );

CREATE POLICY "detected_drives_update_own" ON public.detected_drives
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()))
  WITH CHECK (
    user_id = (select auth.uid())
    AND (booked_showing_id IS NULL OR EXISTS (
          SELECT 1 FROM public.booked_showings b WHERE b.id = booked_showing_id AND b.user_id = (select auth.uid())))
  );

CREATE POLICY "detected_drives_delete_own" ON public.detected_drives
  FOR DELETE TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.detected_drives FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.detected_drives TO authenticated, service_role;

COMMENT ON TABLE public.detected_drives IS
  'Drives the phone noticed, waiting for business or personal. No route is stored. A business drive is the mileage_logs row with the same id.';
