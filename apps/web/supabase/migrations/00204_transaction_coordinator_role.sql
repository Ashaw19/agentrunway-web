-- Migration 00204: "Transaction coordinator" as a People I work with role.
--
-- Andrew's teams use transaction coordinators (the Ellis team's coordinator
-- does the reZEN work; at Royal LePage Select it was the brokerage's admin).
-- Adds 'transaction_coordinator' to the role checks on work_contacts and
-- deal_parties. Idempotent.

ALTER TABLE public.work_contacts DROP CONSTRAINT IF EXISTS work_contacts_role_check;
ALTER TABLE public.work_contacts
  ADD CONSTRAINT work_contacts_role_check CHECK (role IN (
    'inspector', 'lender', 'mortgage_broker', 'lawyer', 'co_op_agent',
    'brokerage_admin', 'transaction_coordinator', 'appraiser', 'contractor', 'other'
  ));

ALTER TABLE public.deal_parties DROP CONSTRAINT IF EXISTS deal_parties_role_check;
ALTER TABLE public.deal_parties
  ADD CONSTRAINT deal_parties_role_check CHECK (role IN (
    'inspector', 'lender', 'mortgage_broker', 'lawyer', 'co_op_agent',
    'brokerage_admin', 'transaction_coordinator', 'appraiser', 'contractor', 'other'
  ));
