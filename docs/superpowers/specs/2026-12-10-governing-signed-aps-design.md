# Only the latest co-signed Agreement of Purchase and Sale governs conditions

Approved by Andrew 2026-12-10 ("Yes, build it"). Amends part 4
(`2026-12-10-email-assistant-part4-document-reading-design.md`).

## Why

Andrew: "There would be initial agreement of purchase and sales that become
outdated once the deal is being negotiated. We must be sure that it's the most
recent, co-signed document that is considered when assessing conditions."
Today every APS read adds its conditions, so a draft's condition stays open and
can alert his phone after the signed version dropped it.

## Rules

1. Reading an APS or amendment also records `coSigned` (both the buyer side
   and the seller side have signed, or the offer is marked accepted by the
   other side) alongside the existing `acceptanceDate`.
2. The governing agreement on a deal file is the read, co-signed APS with the
   latest acceptance date (ties: later `doc_date`, then later `received_at`).
   An APS that isn't co-signed is an offer or counter-offer: its reading is
   kept, its conditions are never written.
3. When the governing agreement changes, every condition whose source is not
   the governing agreement or a governing-eligible amendment becomes status
   `replaced`. A condition the new agreement repeats (same kind and label,
   or the only one of its kind on both sides) is carried: the existing row
   stays, its source moves to the new agreement, its Fulfillment/Waiver
   status stays.
4. An amendment counts only when it is co-signed and dated (acceptance date,
   else doc date) on or after the governing agreement's acceptance date. Only
   such amendments move deadlines or add conditions.
5. `replaced` conditions never show on the checklist and never alert.
6. No governing agreement: the Conditions folder is the standard list, with
   the line "No signed Agreement of Purchase and Sale on file yet." when any
   APS is on file.
7. The deal shows "Conditions from the agreement accepted 11 Feb 2026" with a
   way to open it.
8. Already-read APS and amendment documents are re-read once (set to pending)
   so they carry `coSigned`.

## Approaches

- Latest file received governs: rejected, a counter-offer often arrives after
  the signed agreement.
- Latest co-signed by acceptance date: chosen.

## Builder's calls

- Status `replaced` needs a migration (deal_conditions status check).
- The governing choice is one pure function used by the reader and the deal
  file view, so both always agree.
