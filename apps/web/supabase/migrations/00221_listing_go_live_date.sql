-- 00221: the day a listing goes on the market.
--
-- WHY. A listing appointment had no way to say "I'm getting the listing, it
-- goes live in January" (Andrew, 2026-12-22). Left at "scheduled" the morning
-- briefing kept asking about it; "active" would have started days on market
-- weeks early. The look-back also counted days on market from the appointment.
--
-- While the status is "scheduled" this is an expected date (a month is saved
-- as its last day). Once "active" it is the day the home went live.
-- Rules: packages/core/lib/listing-go-live.ts.

ALTER TABLE public.listing_appointments ADD COLUMN IF NOT EXISTS go_live_date date NULL;

COMMENT ON COLUMN public.listing_appointments.go_live_date IS
  'The day the home goes, or went, on the market. While status is scheduled it is an expected date; a month is saved as its last day.';
