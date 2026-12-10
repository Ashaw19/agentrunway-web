-- ============================================================================
-- Migration 00195: deal files, deal documents, people I work with
--
-- Every deal gets a deal file: one hub that owns the deal's documents and the
-- professionals on it, so the documents follow a pipeline deal into its
-- closed transaction.
--
--   deal_files      one row per deal. Points at a pipeline deal, a
--                   transaction, or both (once the deal closes). Holds the
--                   property flags that decide which documents are expected
--                   (rural, condo, new construction) and the document types
--                   the agent marked as not needed.
--   deal_documents  one row per stored file. doc_type is checked in code, not
--                   here, so a new type needs no migration. A file is stored
--                   once per deal file (unique content hash).
--   work_contacts   the people the agent works with (inspectors, lenders,
--                   lawyers...). Not clients: no CASL consent applies.
--   deal_parties    who is on a deal file, and in what role.
--
-- RETENTION. Deal documents are kept at least seven years after the trade.
-- There is no DELETE policy on deal_documents, deal_files or the
-- deal-documents bucket, and no DELETE grant on the two tables. The one path
-- that removes rows is fn_link_deal_file_to_transaction below: when a closed
-- transaction and its pipeline deal each already have a deal file, it merges
-- them, dropping a document row only when the same file (same content hash)
-- is already on the surviving file, and dropping the emptied hub row. It
-- never touches storage objects.
--
-- OWNERSHIP. RLS checks user_id = auth.uid(), and every insert or update also
-- checks that the deal, deal file or work contact it points at belongs to the
-- same account (RLS alone does not check a foreign key's target).
--
-- Sandbox guard (00066/00067): removed in 00112, so not added here.
-- Data API: new tables need explicit grants (supabase.com/changelog/45329).
-- ============================================================================

-- ── Storage bucket ──────────────────────────────────────────────────────────
-- Private, 50 MB per file. Path: deal-documents/{user_id}/{deal_file_id}/...
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'deal-documents',
  'deal-documents',
  false,
  52428800,  -- 50 MB
  ARRAY[
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/heic',
    'text/plain'
  ]
)
ON CONFLICT (id) DO NOTHING;

-- Path-scoped to the user id (first folder segment). INSERT and SELECT only.
DROP POLICY IF EXISTS "deal_docs_storage_insert" ON storage.objects;
CREATE POLICY "deal_docs_storage_insert"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'deal-documents'
    AND (select auth.uid())::text = (storage.foldername(name))[1]
  );

DROP POLICY IF EXISTS "deal_docs_storage_select" ON storage.objects;
CREATE POLICY "deal_docs_storage_select"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'deal-documents'
    AND (select auth.uid())::text = (storage.foldername(name))[1]
  );

-- ── deal_files ──────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.deal_files (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  pipeline_deal_id  uuid        NULL REFERENCES public.pipeline_deals(id) ON DELETE SET NULL,
  transaction_id    uuid        NULL REFERENCES public.transactions(id)   ON DELETE SET NULL,
  rural             boolean     NOT NULL DEFAULT false,
  condo             boolean     NOT NULL DEFAULT false,
  new_construction  boolean     NOT NULL DEFAULT false,
  not_needed        text[]      NOT NULL DEFAULT '{}',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deal_files_has_deal
    CHECK (pipeline_deal_id IS NOT NULL OR transaction_id IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS deal_files_user_pipeline_deal_key
  ON public.deal_files (user_id, pipeline_deal_id) WHERE pipeline_deal_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS deal_files_user_transaction_key
  ON public.deal_files (user_id, transaction_id) WHERE transaction_id IS NOT NULL;
-- Plain FK indexes, for the ON DELETE SET NULL lookups.
CREATE INDEX IF NOT EXISTS deal_files_pipeline_deal_idx ON public.deal_files (pipeline_deal_id);
CREATE INDEX IF NOT EXISTS deal_files_transaction_idx   ON public.deal_files (transaction_id);
CREATE INDEX IF NOT EXISTS deal_files_user_idx          ON public.deal_files (user_id, created_at);

CREATE TRIGGER deal_files_updated_at
  BEFORE UPDATE ON public.deal_files
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.deal_files ENABLE ROW LEVEL SECURITY;

CREATE POLICY "deal_files_select_own" ON public.deal_files
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

CREATE POLICY "deal_files_insert_own" ON public.deal_files
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (select auth.uid())
    AND (pipeline_deal_id IS NULL OR EXISTS (
          SELECT 1 FROM public.pipeline_deals p
           WHERE p.id = pipeline_deal_id AND p.user_id = (select auth.uid())))
    AND (transaction_id IS NULL OR EXISTS (
          SELECT 1 FROM public.transactions t
           WHERE t.id = transaction_id AND t.user_id = (select auth.uid())))
  );

CREATE POLICY "deal_files_update_own" ON public.deal_files
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()))
  WITH CHECK (
    user_id = (select auth.uid())
    AND (pipeline_deal_id IS NULL OR EXISTS (
          SELECT 1 FROM public.pipeline_deals p
           WHERE p.id = pipeline_deal_id AND p.user_id = (select auth.uid())))
    AND (transaction_id IS NULL OR EXISTS (
          SELECT 1 FROM public.transactions t
           WHERE t.id = transaction_id AND t.user_id = (select auth.uid())))
  );

REVOKE ALL ON public.deal_files FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.deal_files TO authenticated, service_role;

-- ── deal_documents ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.deal_documents (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  deal_file_id       uuid        NOT NULL REFERENCES public.deal_files(id),
  doc_type           text        NOT NULL,
  file_name          text        NOT NULL,
  storage_path       text        NOT NULL,
  mime_type          text,
  size_bytes         bigint,
  content_sha256     text        NOT NULL,
  source             text        NOT NULL CHECK (source IN ('manual', 'email')),
  source_message_id  text        NULL,
  received_at        timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deal_documents_file_sha_key UNIQUE (deal_file_id, content_sha256)
);

CREATE INDEX IF NOT EXISTS deal_documents_user_idx
  ON public.deal_documents (user_id, received_at DESC);

CREATE TRIGGER deal_documents_updated_at
  BEFORE UPDATE ON public.deal_documents
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.deal_documents ENABLE ROW LEVEL SECURITY;

CREATE POLICY "deal_documents_select_own" ON public.deal_documents
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

CREATE POLICY "deal_documents_insert_own" ON public.deal_documents
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (select auth.uid())
    AND EXISTS (SELECT 1 FROM public.deal_files f
                 WHERE f.id = deal_file_id AND f.user_id = (select auth.uid()))
  );

CREATE POLICY "deal_documents_update_own" ON public.deal_documents
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()))
  WITH CHECK (
    user_id = (select auth.uid())
    AND EXISTS (SELECT 1 FROM public.deal_files f
                 WHERE f.id = deal_file_id AND f.user_id = (select auth.uid()))
  );

REVOKE ALL ON public.deal_documents FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.deal_documents TO authenticated, service_role;

-- ── work_contacts ───────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.work_contacts (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name        text        NOT NULL,
  role        text        NOT NULL CHECK (role IN (
                'inspector', 'lender', 'mortgage_broker', 'lawyer', 'co_op_agent',
                'brokerage_admin', 'appraiser', 'contractor', 'other'
              )),
  company     text,
  email       text,
  phone       text,
  notes       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS work_contacts_user_email_key
  ON public.work_contacts (user_id, lower(email)) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_contacts_user_idx
  ON public.work_contacts (user_id, name);

CREATE TRIGGER work_contacts_updated_at
  BEFORE UPDATE ON public.work_contacts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.work_contacts ENABLE ROW LEVEL SECURITY;

CREATE POLICY "work_contacts_select_own" ON public.work_contacts
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));
CREATE POLICY "work_contacts_insert_own" ON public.work_contacts
  FOR INSERT TO authenticated WITH CHECK (user_id = (select auth.uid()));
CREATE POLICY "work_contacts_update_own" ON public.work_contacts
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid())) WITH CHECK (user_id = (select auth.uid()));
CREATE POLICY "work_contacts_delete_own" ON public.work_contacts
  FOR DELETE TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.work_contacts FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.work_contacts TO authenticated, service_role;

-- ── deal_parties ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.deal_parties (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  deal_file_id     uuid        NOT NULL REFERENCES public.deal_files(id),
  work_contact_id  uuid        NOT NULL REFERENCES public.work_contacts(id) ON DELETE CASCADE,
  role             text        NOT NULL CHECK (role IN (
                     'inspector', 'lender', 'mortgage_broker', 'lawyer', 'co_op_agent',
                     'brokerage_admin', 'appraiser', 'contractor', 'other'
                   )),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deal_parties_file_contact_role_key UNIQUE (deal_file_id, work_contact_id, role)
);

CREATE INDEX IF NOT EXISTS deal_parties_work_contact_idx ON public.deal_parties (work_contact_id);
CREATE INDEX IF NOT EXISTS deal_parties_user_idx         ON public.deal_parties (user_id);

CREATE TRIGGER deal_parties_updated_at
  BEFORE UPDATE ON public.deal_parties
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.deal_parties ENABLE ROW LEVEL SECURITY;

CREATE POLICY "deal_parties_select_own" ON public.deal_parties
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

CREATE POLICY "deal_parties_insert_own" ON public.deal_parties
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (select auth.uid())
    AND EXISTS (SELECT 1 FROM public.deal_files f
                 WHERE f.id = deal_file_id AND f.user_id = (select auth.uid()))
    AND EXISTS (SELECT 1 FROM public.work_contacts w
                 WHERE w.id = work_contact_id AND w.user_id = (select auth.uid()))
  );

CREATE POLICY "deal_parties_update_own" ON public.deal_parties
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()))
  WITH CHECK (
    user_id = (select auth.uid())
    AND EXISTS (SELECT 1 FROM public.deal_files f
                 WHERE f.id = deal_file_id AND f.user_id = (select auth.uid()))
    AND EXISTS (SELECT 1 FROM public.work_contacts w
                 WHERE w.id = work_contact_id AND w.user_id = (select auth.uid()))
  );

CREATE POLICY "deal_parties_delete_own" ON public.deal_parties
  FOR DELETE TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.deal_parties FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.deal_parties TO authenticated, service_role;

-- ── fn_link_deal_file_to_transaction ────────────────────────────────────────
-- Called when a pipeline deal closes into a transaction. Returns the deal
-- file id that now carries both deals, or NULL when neither has a file.
--   only the pipeline deal has a file  -> it gets transaction_id
--   only the transaction has a file    -> it gets pipeline_deal_id
--   both have files                    -> the transaction's file merges into
--                                         the pipeline deal's file, then is
--                                         removed (duplicate documents by
--                                         content hash and duplicate parties
--                                         are dropped; storage is untouched)
-- Raises when the caller does not own both deals, or when either file is
-- already tied to a different deal.

CREATE OR REPLACE FUNCTION public.fn_link_deal_file_to_transaction(
  p_pipeline_deal_id uuid, p_transaction_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid      uuid := auth.uid();
  v_pd_file  public.deal_files%ROWTYPE;
  v_tx_file  public.deal_files%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not signed in' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.pipeline_deals
                  WHERE id = p_pipeline_deal_id AND user_id = v_uid) THEN
    RAISE EXCEPTION 'pipeline deal not found' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.transactions
                  WHERE id = p_transaction_id AND user_id = v_uid) THEN
    RAISE EXCEPTION 'transaction not found' USING ERRCODE = '42501';
  END IF;

  -- Lock both candidate rows in one statement, in id order.
  PERFORM 1 FROM public.deal_files
   WHERE user_id = v_uid
     AND (pipeline_deal_id = p_pipeline_deal_id OR transaction_id = p_transaction_id)
   ORDER BY id
   FOR UPDATE;

  SELECT * INTO v_pd_file FROM public.deal_files
   WHERE user_id = v_uid AND pipeline_deal_id = p_pipeline_deal_id;
  SELECT * INTO v_tx_file FROM public.deal_files
   WHERE user_id = v_uid AND transaction_id = p_transaction_id;

  IF v_pd_file.id IS NULL AND v_tx_file.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_pd_file.id IS NOT NULL AND v_tx_file.id IS NOT NULL
     AND v_pd_file.id = v_tx_file.id THEN
    RETURN v_pd_file.id;  -- already linked
  END IF;

  IF v_pd_file.id IS NOT NULL AND v_pd_file.transaction_id IS NOT NULL THEN
    RAISE EXCEPTION 'pipeline deal file is linked to another transaction';
  END IF;

  IF v_tx_file.id IS NOT NULL AND v_tx_file.pipeline_deal_id IS NOT NULL THEN
    RAISE EXCEPTION 'transaction file is linked to another pipeline deal';
  END IF;

  IF v_tx_file.id IS NULL THEN
    UPDATE public.deal_files SET transaction_id = p_transaction_id
     WHERE id = v_pd_file.id;
    RETURN v_pd_file.id;
  END IF;

  IF v_pd_file.id IS NULL THEN
    UPDATE public.deal_files SET pipeline_deal_id = p_pipeline_deal_id
     WHERE id = v_tx_file.id;
    RETURN v_tx_file.id;
  END IF;

  -- Both deals have a file: merge the transaction's file into the pipeline
  -- deal's file.
  DELETE FROM public.deal_documents d
   WHERE d.deal_file_id = v_tx_file.id
     AND EXISTS (SELECT 1 FROM public.deal_documents k
                  WHERE k.deal_file_id = v_pd_file.id
                    AND k.content_sha256 = d.content_sha256);
  UPDATE public.deal_documents SET deal_file_id = v_pd_file.id
   WHERE deal_file_id = v_tx_file.id;

  DELETE FROM public.deal_parties d
   WHERE d.deal_file_id = v_tx_file.id
     AND EXISTS (SELECT 1 FROM public.deal_parties k
                  WHERE k.deal_file_id = v_pd_file.id
                    AND k.work_contact_id = d.work_contact_id
                    AND k.role = d.role);
  UPDATE public.deal_parties SET deal_file_id = v_pd_file.id
   WHERE deal_file_id = v_tx_file.id;

  DELETE FROM public.deal_files WHERE id = v_tx_file.id;

  UPDATE public.deal_files
     SET transaction_id   = p_transaction_id,
         rural            = v_pd_file.rural OR v_tx_file.rural,
         condo            = v_pd_file.condo OR v_tx_file.condo,
         new_construction = v_pd_file.new_construction OR v_tx_file.new_construction,
         not_needed       = ARRAY(SELECT DISTINCT u
                                    FROM unnest(v_pd_file.not_needed || v_tx_file.not_needed) AS u
                                   ORDER BY u)
   WHERE id = v_pd_file.id;

  RETURN v_pd_file.id;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_link_deal_file_to_transaction(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_link_deal_file_to_transaction(uuid, uuid) TO authenticated;
