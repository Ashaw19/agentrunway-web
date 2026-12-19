-- 00217: a member's figures are visible to the team's leaders and to that
-- member, nobody else; and the team tables' policies work again.
--
-- What was wrong (checked in prod by counts only, 2026-12-19):
--
-- 1. org_agent_performance (00159, then 00211) checked only that the caller
--    is an active member of the org. A plain agent could read every
--    teammate's GCI, deals, pipeline, goal, experience, name and photo.
--
-- 2. Every policy on organization_members reads organization_members, so
--    Postgres refuses it: "infinite recursion detected in policy". The
--    policies on organizations, organization_invitations and
--    security_audit_log read that table too. No signed-in user, owner
--    included, could read any of the four.
--
-- 3. team_leader is a leader in the app (and in the fn_org_* report
--    functions, 00060) but these policies named only owner and admin.
--
-- Fixing 2 makes writes work that the recursion error had been stopping by
-- accident, so this file also closes the ones nobody should have: a leader
-- changing an agent's sharing tier or giving consent for them, adding a
-- person as an active member, removing the owner, or editing the org's
-- billing and ownership columns.
--
-- Leaders = owner, admin, team_leader. Same list as ORG_LEADER_ROLES in
-- packages/core/types/organizations.ts.

-- ── 1. Who am I in which org ────────────────────────────────────────────────
-- SECURITY DEFINER so a policy can ask without triggering the policy on
-- organization_members again. They only ever answer about the caller. They
-- live in `private`, which PostgREST does not expose.

CREATE OR REPLACE FUNCTION private.my_org_ids(p_include_pending boolean DEFAULT false)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT m.org_id
  FROM public.organization_members m
  WHERE m.user_id = (SELECT auth.uid())
    AND (
      m.status = 'active'::public.org_member_status
      OR (p_include_pending AND m.status = 'pending'::public.org_member_status)
    );
$$;

COMMENT ON FUNCTION private.my_org_ids(boolean) IS
  'Orgs the caller actively belongs to (optionally also those they have been invited into and not yet consented to). For RLS policies.';

CREATE OR REPLACE FUNCTION private.my_led_org_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT m.org_id
  FROM public.organization_members m
  WHERE m.user_id = (SELECT auth.uid())
    AND m.status = 'active'::public.org_member_status
    AND m.role IN ('owner', 'admin', 'team_leader');
$$;

COMMENT ON FUNCTION private.my_led_org_ids() IS
  'Orgs the caller leads: active owner, admin or team_leader. For RLS policies.';

REVOKE ALL ON FUNCTION private.my_org_ids(boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION private.my_led_org_ids()    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.my_org_ids(boolean) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.my_led_org_ids()    TO authenticated, service_role;

-- ── 2. Performance rows: leaders see the team, a member sees their own ──────
-- The figures themselves are 00211's, unchanged, moved into one function that
-- both the view and the team averages read. It has no caller check, so
-- nobody but the two functions below may call it.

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
  WHERE om.org_id = p_org_id
    AND om.status = 'active'::public.org_member_status;
$$;

REVOKE ALL ON FUNCTION private.org_member_performance(uuid) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION private.org_member_performance(uuid) IS
  'Every active member''s figures for one org, with NO caller check. Only org_agent_performance_rows() and org_team_averages() call it; never grant it.';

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
  SELECT p.*
  FROM public.organizations o
  CROSS JOIN LATERAL private.org_member_performance(o.id) p
  WHERE
    -- Server-side jobs on the service-role key (lib/data-export.ts).
    (SELECT auth.jwt() ->> 'role') = 'service_role'
    OR (
      -- Only orgs the caller actively belongs to. Signed out matches nothing.
      o.id IN (SELECT private.my_org_ids())
      AND (
        -- Leaders see every member; everyone else only their own row.
        o.id IN (SELECT private.my_led_org_ids())
        OR p.user_id = (SELECT auth.uid())
      )
    );
$$;

REVOKE ALL ON FUNCTION private.org_agent_performance_rows() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.org_agent_performance_rows() TO authenticated, service_role;

COMMENT ON VIEW public.org_agent_performance IS
  'Org dashboard metrics per active member. SECURITY INVOKER: rows come from private.org_agent_performance_rows(). An owner, admin or team_leader gets every active member of the org; any other member gets only their own row (00217); service_role gets all. Tier 3 data is structurally absent.';

-- ── 3. Team averages for members who can't see teammates ────────────────────
-- One row of averages, no names, ids or per-person figures.
--
-- An average can still give a person away: if one agent on a team of seven
-- has closed deals, average × 7 is that agent's income. So each figure is
-- NULL unless at least 3 OTHER members contributed something to it. Dollar
-- averages are rounded to the nearest 1,000 so a change from one day to the
-- next doesn't spell out a teammate's commission.

CREATE OR REPLACE FUNCTION private.org_team_averages(p_org_id uuid)
RETURNS TABLE (
  member_count       integer,
  avg_ytd_gci        numeric,
  avg_deal_count     numeric,
  avg_pipeline_count numeric,
  avg_pipeline_value numeric
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    count(*)::integer,
    CASE WHEN count(*) FILTER (WHERE p.ytd_gci > 0        AND p.user_id <> (SELECT auth.uid())) >= 3
         THEN round(avg(p.ytd_gci), -3) END,
    CASE WHEN count(*) FILTER (WHERE p.deal_count > 0     AND p.user_id <> (SELECT auth.uid())) >= 3
         THEN round(avg(p.deal_count), 1) END,
    CASE WHEN count(*) FILTER (WHERE p.pipeline_count > 0 AND p.user_id <> (SELECT auth.uid())) >= 3
         THEN round(avg(p.pipeline_count), 1) END,
    CASE WHEN count(*) FILTER (WHERE p.pipeline_value > 0 AND p.user_id <> (SELECT auth.uid())) >= 3
         THEN round(avg(p.pipeline_value), -3) END
  FROM private.org_member_performance(p_org_id) p
  WHERE p_org_id IN (SELECT private.my_org_ids())
  HAVING count(*) > 0;
$$;

REVOKE ALL ON FUNCTION private.org_team_averages(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.org_team_averages(uuid) TO authenticated, service_role;

-- The callable one. Runs with the caller's rights, like the view.
CREATE OR REPLACE FUNCTION public.fn_org_team_averages(p_org_id uuid)
RETURNS TABLE (
  member_count       integer,
  avg_ytd_gci        numeric,
  avg_deal_count     numeric,
  avg_pipeline_count numeric,
  avg_pipeline_value numeric
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT a.member_count, a.avg_ytd_gci, a.avg_deal_count, a.avg_pipeline_count, a.avg_pipeline_value
  FROM private.org_team_averages(p_org_id) a;
$$;

REVOKE ALL ON FUNCTION public.fn_org_team_averages(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_org_team_averages(uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.fn_org_team_averages(uuid) IS
  'Anonymous team averages for any active member of the org. Each figure is NULL unless at least 3 other members contributed to it; dollars are rounded to the nearest 1,000. No row for non-members.';

-- ── 4. Policies: no self-reference, and team_leader is a leader ─────────────

-- organizations. Someone who accepted an invite and hasn't consented yet can
-- read the org, so the consent page can say who is asking.
DROP POLICY IF EXISTS "org_member_read" ON public.organizations;
CREATE POLICY "org_member_read" ON public.organizations
  FOR SELECT TO authenticated
  USING (id IN (SELECT private.my_org_ids(true)));

DROP POLICY IF EXISTS "org_admin_update" ON public.organizations;
CREATE POLICY "org_admin_update" ON public.organizations
  FOR UPDATE TO authenticated
  USING      (id IN (SELECT private.my_led_org_ids()))
  WITH CHECK (id IN (SELECT private.my_led_org_ids()));

-- The settings page edits these three. Plan, seats, beta flag, Stripe ids and
-- owner_id are written by the server only.
REVOKE UPDATE ON public.organizations FROM authenticated, anon;
GRANT UPDATE (name, anonymize_agents, org_goal_gci) ON public.organizations TO authenticated;

-- organization_members
DROP POLICY IF EXISTS "member_list_read" ON public.organization_members;
CREATE POLICY "member_list_read" ON public.organization_members
  FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR org_id IN (SELECT private.my_org_ids())
  );

-- No INSERT policy: people join by accepting an invitation, which the server
-- records (acceptInvitation). A direct insert could have made anyone an
-- active member, figures visible, without their consent.
DROP POLICY IF EXISTS "admin_insert_member" ON public.organization_members;

DROP POLICY IF EXISTS "admin_or_self_update_member" ON public.organization_members;
CREATE POLICY "admin_or_self_update_member" ON public.organization_members
  FOR UPDATE TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR (org_id IN (SELECT private.my_led_org_ids()) AND role <> 'owner'::public.org_member_role)
  )
  WITH CHECK (
    (
      user_id = (SELECT auth.uid())
      OR org_id IN (SELECT private.my_led_org_ids())
    )
    AND public.new_role_is_not_owner(role)
  );

DROP POLICY IF EXISTS "admin_delete_member" ON public.organization_members;
CREATE POLICY "admin_delete_member" ON public.organization_members
  FOR DELETE TO authenticated
  USING (
    org_id IN (SELECT private.my_led_org_ids())
    AND role <> 'owner'::public.org_member_role
  );

-- organization_invitations
DROP POLICY IF EXISTS "admin_manage_invitations" ON public.organization_invitations;
CREATE POLICY "admin_manage_invitations" ON public.organization_invitations
  FOR ALL TO authenticated
  USING (org_id IN (SELECT private.my_led_org_ids()))
  WITH CHECK (
    org_id IN (SELECT private.my_led_org_ids())
    AND invited_by = (SELECT auth.uid())
    AND public.new_role_is_not_owner(role)
  );

-- security_audit_log. Still append-only: no UPDATE or DELETE policy.
DROP POLICY IF EXISTS "audit_insert" ON public.security_audit_log;
CREATE POLICY "audit_insert" ON public.security_audit_log
  FOR INSERT TO authenticated
  WITH CHECK (
    actor_id = (SELECT auth.uid())
    AND org_id IN (SELECT private.my_org_ids())
  );

DROP POLICY IF EXISTS "audit_admin_read" ON public.security_audit_log;
CREATE POLICY "audit_admin_read" ON public.security_audit_log
  FOR SELECT TO authenticated
  USING (org_id IN (SELECT private.my_led_org_ids()));

-- ── 5. Who may change what on a membership ──────────────────────────────────
-- 00116's trigger let owner and admin change anything on any member, and let
-- a member change neither role nor status, so nobody could finish joining
-- (pending to active on consent) or leave. Now:
--   * Nobody moves a membership to another person or org.
--   * Sharing tier, consent and joined date: the member only. Tier 2 is an
--     opt-in, so a leader can't turn it on.
--   * Role: leaders only, and never to or from owner.
--   * Status, by the member: join (pending to active, with consent) or leave.
--   * Status, by a leader: suspend, remove, or lift a suspension. Not join
--     on someone's behalf, and not bring back someone who left.

CREATE OR REPLACE FUNCTION public.guard_org_member_self_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid       uuid := auth.uid();
  v_is_self   boolean;
  v_is_leader boolean;
BEGIN
  -- The server (service role) and migrations have no auth.uid().
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.id      IS DISTINCT FROM OLD.id      THEN RAISE EXCEPTION 'cannot change id';      END IF;
  IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN RAISE EXCEPTION 'cannot change user_id'; END IF;
  IF NEW.org_id  IS DISTINCT FROM OLD.org_id  THEN RAISE EXCEPTION 'cannot change org_id';  END IF;

  v_is_self   := OLD.user_id = v_uid;
  v_is_leader := OLD.org_id IN (SELECT private.my_led_org_ids());

  IF NOT v_is_self AND (
       NEW.data_sharing_tier  IS DISTINCT FROM OLD.data_sharing_tier
    OR NEW.consent_granted_at IS DISTINCT FROM OLD.consent_granted_at
    OR NEW.consent_version    IS DISTINCT FROM OLD.consent_version
    OR NEW.joined_at          IS DISTINCT FROM OLD.joined_at
  ) THEN
    RAISE EXCEPTION 'sharing and consent can only be changed by the member';
  END IF;

  IF NEW.role IS DISTINCT FROM OLD.role THEN
    IF NOT v_is_leader THEN
      RAISE EXCEPTION 'role can only be changed by a team leader';
    END IF;
    IF OLD.role = 'owner' OR NEW.role = 'owner' THEN
      RAISE EXCEPTION 'the owner role cannot be changed here';
    END IF;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF v_is_self AND OLD.status = 'pending' AND NEW.status = 'active'
       AND NEW.consent_granted_at IS NOT NULL THEN
      NULL; -- joining, with consent
    ELSIF v_is_self AND NEW.status = 'departed' AND OLD.role <> 'owner' THEN
      NULL; -- leaving
    ELSIF v_is_leader AND OLD.role <> 'owner' AND (
            (NEW.status IN ('suspended', 'departed') AND OLD.status <> 'departed')
         OR (NEW.status = 'active' AND OLD.status = 'suspended')
       ) THEN
      NULL; -- suspending, removing, or lifting a suspension
    ELSE
      RAISE EXCEPTION 'that membership status change is not allowed';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.guard_org_member_self_update() FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.guard_org_member_self_update() IS
  'Who may change what on a membership: sharing and consent only by the member, role only by a leader (never to or from owner), status by the member (join with consent, leave) or a leader (suspend, remove, lift a suspension).';

-- ── 6. Say what is shared ───────────────────────────────────────────────────

COMMENT ON COLUMN public.organization_members.data_sharing_tier IS
  'tier1 = basic sharing with the team''s leaders; tier2 = the member also opted in to GCI by month. Expense ratios are not shared at any tier. The full list is TEAM_SHARING_DISCLOSURE in packages/core/types/organizations.ts.';
