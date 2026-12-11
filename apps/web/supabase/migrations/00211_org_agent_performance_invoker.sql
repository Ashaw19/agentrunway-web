-- 00211: org_agent_performance becomes a SECURITY INVOKER view.
-- (Applied in prod on 2026-12-10 under the name 00201_org_agent_performance_invoker,
-- before 00201 was taken on main; renumbered here. The COMMENT below keeps the
-- text prod has.)
--
-- The Supabase security advisor (2026-12-10) lists ERROR
-- security_definer_view on public.org_agent_performance. 00113 made it run
-- as its owner on purpose and 00159 added a caller-membership filter, but
-- a definer view in the API schema is still the flagged pattern.
--
-- Why not a plain `security_invoker = true`: transactions, pipeline_deals
-- and user_settings each allow a user to read only their own rows. Under
-- invoker rights a team leader on /org or /org/reports would see every
-- other member with $0 GCI, 0 deals, no goal and the name "Agent".
--
-- So the cross-member read moves into one guarded function in the
-- `private` schema, which PostgREST does not expose (no /rest/v1/rpc
-- route). The view keeps its name, columns and grants and runs with the
-- caller's rights; the only thing it reads is that function. The function
-- returns rows only for orgs the caller is an active member of, exactly as
-- the 00159 view did, and nothing for anon.
--
-- One change from 00159: a service-role caller (lib/data-export.ts uses
-- the admin client and filters by user_id) gets rows again. Under 00159
-- auth.uid() was NULL for it, so the export's org file was always empty.
--
-- Readers (unchanged): app/(app)/org/page.tsx, app/(app)/org/reports/
-- page.tsx, app/api/chat/route.ts, lib/actions/org-actions.ts (all signed-in
-- user client, filter by org_id) and lib/data-export.ts (service role).

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

CREATE OR REPLACE FUNCTION private.org_agent_performance_rows()
RETURNS TABLE (
  org_id            uuid,
  user_id           uuid,
  role              public.org_member_role,
  status            public.org_member_status,
  data_sharing_tier public.data_sharing_tier,
  ytd_gci           numeric(14,2),
  deal_count        integer,
  pipeline_count    integer,
  pipeline_value    numeric(14,2),
  goal_gci          numeric(14,2),
  experience_years  integer,
  monthly_gci       jsonb,
  agent_name        text,
  avatar_url        text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    om.org_id,
    om.user_id,
    om.role,
    om.status,
    om.data_sharing_tier,
    (COALESCE(tx_agg.ytd_gci, 0::numeric))::numeric(14,2),
    (COALESCE(tx_agg.deal_count, 0::bigint))::integer,
    (COALESCE(pl_agg.pipeline_count, 0::bigint))::integer,
    (COALESCE(pl_agg.pipeline_value, 0::numeric))::numeric(14,2),
    (COALESCE(us.goal_gci, 0::numeric))::numeric(14,2),
    us.experience_years,
    CASE
      WHEN om.data_sharing_tier = 'tier2'::public.data_sharing_tier THEN tx_agg.monthly_gci
      ELSE NULL::jsonb
    END,
    COALESCE(NULLIF(us.display_name, ''::text), 'Agent'::text),
    us.avatar_url
  FROM public.organization_members om
  LEFT JOIN public.user_settings us ON us.user_id = om.user_id
  LEFT JOIN LATERAL (
    SELECT
      sum(COALESCE(tx.gci_override, tx.sale_price * tx.commission_pct) * COALESCE(tx.team_split_pct, 1::numeric)) AS ytd_gci,
      count(*) AS deal_count,
      jsonb_object_agg(
        (EXTRACT(month FROM tx.date))::text,
        COALESCE(tx.gci_override, tx.sale_price * tx.commission_pct) * COALESCE(tx.team_split_pct, 1::numeric)
      ) AS monthly_gci
    FROM public.transactions tx
    WHERE tx.user_id = om.user_id
      AND tx.status = 'closed'::public.transaction_status
      AND EXTRACT(year FROM tx.date) = EXTRACT(year FROM now())
  ) tx_agg ON true
  LEFT JOIN LATERAL (
    SELECT
      count(*) AS pipeline_count,
      sum(pd.estimated_price * pd.estimated_commission_pct) AS pipeline_value
    FROM public.pipeline_deals pd
    WHERE pd.user_id = om.user_id
  ) pl_agg ON true
  WHERE om.status = 'active'::public.org_member_status
    AND (
      -- Caller isolation: only orgs the requesting user actively belongs
      -- to. anon (auth.uid() IS NULL) matches nothing.
      om.org_id IN (
        SELECT my.org_id
        FROM public.organization_members my
        WHERE my.user_id = (SELECT auth.uid())
          AND my.status = 'active'::public.org_member_status
      )
      -- Server-side jobs on the service-role key (data export).
      OR (SELECT auth.jwt() ->> 'role') = 'service_role'
    );
$$;

REVOKE ALL ON FUNCTION private.org_agent_performance_rows() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.org_agent_performance_rows() TO authenticated, service_role;

-- Same name, columns, order and types as before, so CREATE OR REPLACE keeps
-- the existing grants (authenticated + service_role SELECT, anon none).
-- Function results drop numeric typmods, hence the (14,2) casts here.
CREATE OR REPLACE VIEW public.org_agent_performance
WITH (security_invoker = true, security_barrier = true) AS
SELECT
  r.org_id,
  r.user_id,
  r.role,
  r.status,
  r.data_sharing_tier,
  r.ytd_gci::numeric(14,2)        AS ytd_gci,
  r.deal_count,
  r.pipeline_count,
  r.pipeline_value::numeric(14,2) AS pipeline_value,
  r.goal_gci::numeric(14,2)       AS goal_gci,
  r.experience_years,
  r.monthly_gci,
  r.agent_name,
  r.avatar_url
FROM private.org_agent_performance_rows() r;

REVOKE ALL ON public.org_agent_performance FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.org_agent_performance FROM authenticated;

COMMENT ON VIEW public.org_agent_performance IS
  'Org dashboard metrics per active member. SECURITY INVOKER (00201): rows come from private.org_agent_performance_rows(), which runs as owner and returns only orgs the caller actively belongs to (or all, for service_role). Tier 3 data is structurally absent.';
