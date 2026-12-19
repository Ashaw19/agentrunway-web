-- ============================================================================
-- 00219 · Teams: GCI by month, and two tables only the server writes to
-- ============================================================================
-- 1. GCI by month kept one deal per month. monthly_gci was jsonb_object_agg
--    over one row per deal, keyed by month, and a repeated key keeps only the
--    last value. Deals are now summed by month first. The yearly total and
--    the deal count don't change.
-- 2. Any active member could write an audit log entry with a made-up action,
--    target, details or date through the API; only actor_id was checked. The
--    server writes the log now (logAudit, service role), after it has checked
--    who is asking. Leaders still read it.
-- 3. Any signed-in user could insert an organization with any plan, seat
--    count or beta flag. createOrganization now creates it on the server.
--
-- Idempotent.
-- ============================================================================

-- ── 1. GCI by month ─────────────────────────────────────────────────────────
-- 00217's function with the closed-deal part summed in two steps. Still has
-- no caller check, and still granted to nobody.

CREATE OR REPLACE FUNCTION private.org_member_performance(p_org_id uuid)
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
SET search_path = ''
AS $$
  SELECT
    om.org_id,
    om.user_id,
    om.role,
    om.status,
    om.data_sharing_tier,
    (COALESCE(tx_agg.ytd_gci, 0::numeric))::numeric(14,2),
    (COALESCE(tx_agg.deal_count, 0::numeric))::integer,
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
      sum(by_month.gci)   AS ytd_gci,
      sum(by_month.deals) AS deal_count,
      jsonb_object_agg(by_month.month, by_month.gci) AS monthly_gci
    FROM (
      SELECT
        (EXTRACT(month FROM tx.date))::text AS month,
        COALESCE(
          sum(COALESCE(tx.gci_override, tx.sale_price * tx.commission_pct) * COALESCE(tx.team_split_pct, 1::numeric)),
          0::numeric
        ) AS gci,
        count(*) AS deals
      FROM public.transactions tx
      WHERE tx.user_id = om.user_id
        AND tx.status = 'closed'::public.transaction_status
        AND EXTRACT(year FROM tx.date) = EXTRACT(year FROM now())
      GROUP BY 1
    ) by_month
  ) tx_agg ON true
  LEFT JOIN LATERAL (
    SELECT
      count(*) AS pipeline_count,
      sum(pd.estimated_price * pd.estimated_commission_pct) AS pipeline_value
    FROM public.pipeline_deals pd
    WHERE pd.user_id = om.user_id
  ) pl_agg ON true
  WHERE om.org_id = p_org_id
    AND om.status = 'active'::public.org_member_status;
$$;

REVOKE ALL ON FUNCTION private.org_member_performance(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ── 2. Audit log: written by the server only ────────────────────────────────

DROP POLICY IF EXISTS "audit_insert" ON public.security_audit_log;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.security_audit_log FROM authenticated, anon;

COMMENT ON TABLE public.security_audit_log IS
  'Team audit trail. Append-only, and written by the server only (logAudit in lib/actions/org-actions.ts). An active owner, admin or team_leader can read it.';

-- ── 3. Organizations: created by the server only ────────────────────────────

DROP POLICY IF EXISTS "org_owner_insert" ON public.organizations;
REVOKE INSERT, TRUNCATE ON public.organizations FROM authenticated, anon;
