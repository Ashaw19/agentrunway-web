-- 00222: family, friends and clients.
--
-- WHY. Everyone in the CRM was treated as a client: an old friend had a
-- "glad we connected" email waiting (Andrew, 2026-12-22). Family and friends
-- get a personal check-in once a quarter, with no real estate in it.
--
-- Two separate labels, because one person can be both: a relative who is
-- selling a home is family AND a client.
--   personal_circle  family, friend, or null
--   is_client        the agent marked them a client. Anyone with a deal, a
--                    potential deal or an active stage counts as a client
--                    without it (packages/core/lib/people-groups.ts).
-- Neither label: not sorted yet, so no check-ins and no welcome emails.
--
-- family_last_names: a new person with one of these last names is family
-- from the start. It never changes a label the agent set afterwards.

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS personal_circle text NULL,
  ADD COLUMN IF NOT EXISTS is_client boolean NOT NULL DEFAULT false;

ALTER TABLE public.clients DROP CONSTRAINT IF EXISTS clients_personal_circle_check;
ALTER TABLE public.clients ADD CONSTRAINT clients_personal_circle_check
  CHECK (personal_circle IS NULL OR personal_circle IN ('family', 'friend'));

COMMENT ON COLUMN public.clients.personal_circle IS
  'family or friend: one personal check-in a quarter, never real estate outreach. Null when neither. Separate from is_client: a person can be both.';
COMMENT ON COLUMN public.clients.is_client IS
  'The agent marked this person a client. A deal, a potential deal or an active stage counts too, without this flag.';

CREATE INDEX IF NOT EXISTS idx_clients_personal_circle
  ON public.clients (user_id, personal_circle)
  WHERE personal_circle IS NOT NULL AND archived_at IS NULL;

ALTER TABLE public.user_settings
  ADD COLUMN IF NOT EXISTS family_last_names text[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN public.user_settings.family_last_names IS
  'Last names that make a newly added person family.';

CREATE OR REPLACE FUNCTION public.clients_family_by_last_name()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_last text;
BEGIN
  IF NEW.personal_circle IS NOT NULL THEN
    RETURN NEW;
  END IF;
  -- The last name on file, else the last word of a name of two or more words.
  v_last := lower(btrim(coalesce(
    nullif(btrim(NEW.last_name), ''),
    substring(btrim(NEW.name) from '\s(\S+)$')
  )));
  IF v_last IS NOT NULL AND EXISTS (
    SELECT 1
      FROM public.user_settings s, unnest(s.family_last_names) AS n(name)
     WHERE s.user_id = NEW.user_id AND lower(btrim(n.name)) = v_last
  ) THEN
    NEW.personal_circle := 'family';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_clients_family_by_last_name ON public.clients;
CREATE TRIGGER trg_clients_family_by_last_name
  BEFORE INSERT ON public.clients
  FOR EACH ROW EXECUTE FUNCTION public.clients_family_by_last_name();
