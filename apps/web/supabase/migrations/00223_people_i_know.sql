-- 00223: people the agent knows who are neither friends nor clients.
--
-- WHY. After sorting everyone, some were left who are just people Andrew has
-- met (2026-12-22). With no label they stayed under "Not sorted" with anyone
-- new. "acquaintance" is their label: no check-ins and no outreach. A deal, a
-- potential deal, an active stage or the client mark still makes them a
-- client (packages/core/lib/people-groups.ts).

ALTER TABLE public.clients DROP CONSTRAINT IF EXISTS clients_personal_circle_check;
ALTER TABLE public.clients ADD CONSTRAINT clients_personal_circle_check
  CHECK (personal_circle IS NULL OR personal_circle IN ('family', 'friend', 'acquaintance'));

COMMENT ON COLUMN public.clients.personal_circle IS
  'family or friend: one personal check-in a quarter, never real estate outreach. acquaintance: just someone the agent knows, no check-ins or outreach. Null: not sorted. Separate from is_client: a person can be family and a client.';
