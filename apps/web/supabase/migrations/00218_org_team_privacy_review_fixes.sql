-- ============================================================================
-- 00218 · Team privacy: five gaps found in review of 00217
-- ============================================================================
-- 1. A leader could make an invited person active without their consent:
--    pending to suspended, then "lift" the suspension. Suspending now starts
--    from active only, and lifting one needs consent on record.
-- 2. recruitment_pages and recruitment_applications checked the caller's role
--    but not that the membership is active, so a removed admin kept access to
--    applicants' names and contact details. Until 00217 those policies failed
--    on the recursion error; 00217 fixed the error and so exposed this.
--    (Prod still had 00071's policy on recruitment_pages. Both sets of names
--    are dropped here.)
-- 3. The team average included the caller, whose own figures are theirs to
--    edit. Nudging them until the rounded average flipped gave the others'
--    exact total. The average now covers the OTHER members only, so nothing
--    the caller enters moves it. Rounding is wider (dollars to the nearest
--    5,000, counts to the nearest half) so one teammate's closing doesn't
--    show up as a figure.
-- 4. An admin or team_leader could change their own role. Nobody can now.
-- 5. The owner couldn't change their own sharing tier: the policy refused any
--    update that left role = 'owner'. The trigger already protects that role.
--
-- Idempotent.
-- ============================================================================

-- ── 1 and 4. Membership changes ─────────────────────────────────────────────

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
    IF v_is_self OR NOT v_is_leader THEN
      RAISE EXCEPTION 'role can only be changed by another team leader';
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
            (NEW.status = 'departed'  AND OLD.status <> 'departed')
         OR (NEW.status = 'suspended' AND OLD.status = 'active')
         OR (NEW.status = 'active'    AND OLD.status = 'suspended' AND OLD.consent_granted_at IS NOT NULL)
       ) THEN
      NULL; -- removing, suspending, or lifting a suspension
    ELSE
      RAISE EXCEPTION 'that membership status change is not allowed';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.guard_org_member_self_update() FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.guard_org_member_self_update() IS
  'Who may change what on a membership: sharing and consent only by the member, role only by another leader (never to or from owner), status by the member (join with consent, leave) or a leader (remove, suspend an active member, lift a suspension for someone who consented).';

-- ── 5. The owner's own sharing tier ─────────────────────────────────────────

DROP POLICY IF EXISTS "admin_or_self_update_member" ON public.organization_members;
CREATE POLICY "admin_or_self_update_member" ON public.organization_members
  FOR UPDATE TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR (org_id IN (SELECT private.my_led_org_ids()) AND role <> 'owner'::public.org_member_role)
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    OR (org_id IN (SELECT private.my_led_org_ids()) AND public.new_role_is_not_owner(role))
  );

-- ── 2. Recruitment: active leaders only ─────────────────────────────────────

DROP POLICY IF EXISTS "Org admins manage recruitment pages" ON public.recruitment_pages;
DROP POLICY IF EXISTS recruitment_pages_select ON public.recruitment_pages;
DROP POLICY IF EXISTS recruitment_pages_insert ON public.recruitment_pages;
DROP POLICY IF EXISTS recruitment_pages_update ON public.recruitment_pages;
DROP POLICY IF EXISTS recruitment_pages_delete ON public.recruitment_pages;
DROP POLICY IF EXISTS recruitment_pages_leaders ON public.recruitment_pages;
CREATE POLICY recruitment_pages_leaders ON public.recruitment_pages
  FOR ALL TO authenticated
  USING      (org_id IN (SELECT private.my_led_org_ids()))
  WITH CHECK (org_id IN (SELECT private.my_led_org_ids()));

DROP POLICY IF EXISTS "Org admins view applications" ON public.recruitment_applications;
CREATE POLICY "Org admins view applications" ON public.recruitment_applications
  FOR SELECT TO authenticated
  USING (
    recruitment_page_id IN (
      SELECT rp.id FROM public.recruitment_pages rp
      WHERE rp.org_id IN (SELECT private.my_led_org_ids())
    )
  );

-- ── 3. Averages of the other members ────────────────────────────────────────
-- member_count is still everyone active in the org, the caller included.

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
  WITH others AS (
    SELECT p.ytd_gci, p.deal_count, p.pipeline_count, p.pipeline_value
    FROM private.org_member_performance(p_org_id) p
    WHERE p.user_id <> (SELECT auth.uid())
  )
  SELECT
    count(*)::integer + 1,
    CASE WHEN count(*) FILTER (WHERE o.ytd_gci > 0) >= 3
         THEN round(avg(o.ytd_gci) / 5000) * 5000 END,
    CASE WHEN count(*) FILTER (WHERE o.deal_count > 0) >= 3
         THEN round(avg(o.deal_count) * 2) / 2 END,
    CASE WHEN count(*) FILTER (WHERE o.pipeline_count > 0) >= 3
         THEN round(avg(o.pipeline_count) * 2) / 2 END,
    CASE WHEN count(*) FILTER (WHERE o.pipeline_value > 0) >= 3
         THEN round(avg(o.pipeline_value) / 5000) * 5000 END
  FROM others o
  HAVING p_org_id IN (SELECT private.my_org_ids());
$$;

REVOKE ALL ON FUNCTION private.org_team_averages(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.org_team_averages(uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.fn_org_team_averages(uuid) IS
  'Anonymous averages of the caller''s teammates (the caller is left out), for any active member of the org. Each figure is NULL unless at least 3 of them contributed to it; dollars are rounded to the nearest 5,000 and counts to the nearest half. member_count includes the caller. No row for non-members.';
