-- Migration 00215: realtors in People I work with.
--
-- Andrew tracks the Saint John agents he deals with so he can put them on a
-- deal. The existing 'co_op_agent' role is shown as "Realtor"; it keeps its
-- id so the email assistant, the trust rules and old rows need no change.
--
-- work_contacts gains the details a realtor profile needs:
--   office_phone  the brokerage line (phone stays the cell)
--   website       their own or brokerage page
--   on_my_team    a teammate (Andrew's own team or brokerage), kept apart
--                 from agents at other brokerages
-- deal_parties gains agent_side: on a deal, a realtor is the listing agent or
-- the buyer's agent. Null for every other role, or when not known.
-- Idempotent.

ALTER TABLE public.work_contacts ADD COLUMN IF NOT EXISTS office_phone text;
ALTER TABLE public.work_contacts ADD COLUMN IF NOT EXISTS website      text;
ALTER TABLE public.work_contacts ADD COLUMN IF NOT EXISTS on_my_team   boolean NOT NULL DEFAULT false;

ALTER TABLE public.deal_parties ADD COLUMN IF NOT EXISTS agent_side text;
ALTER TABLE public.deal_parties DROP CONSTRAINT IF EXISTS deal_parties_agent_side_check;
ALTER TABLE public.deal_parties
  ADD CONSTRAINT deal_parties_agent_side_check
  CHECK (agent_side IS NULL OR (role = 'co_op_agent' AND agent_side IN ('listing', 'buyer')));
