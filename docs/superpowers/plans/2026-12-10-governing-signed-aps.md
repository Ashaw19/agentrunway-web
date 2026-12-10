# Governing signed APS Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Conditions come only from the latest co-signed Agreement of Purchase and Sale (plus co-signed amendments after it); conditions from superseded agreements become `replaced`.

**Architecture:** The reader adds `coSigned`. A pure `governingAgreement()` picks the governing APS from stored readings. The read queue writes conditions only from the governing APS and eligible amendments, and marks the rest `replaced`. The deal file view and alerts respect it.

**Tech Stack:** Next.js 16, Supabase (migration via MCP, project wlxkvnbncfzkmxzexgxt), AI SDK 6, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-governing-signed-aps-design.md`

## Global Constraints

- Migration number 00206. Controller applies it.
- Never delete condition rows; superseded ones get status `replaced`.
- A document type Andrew set (`doc_type_source='user'`) still decides the path (`effectiveDocType` in read-documents.ts).
- Alerts fire only for status `open` (unchanged) and only when the source document is the governing APS or an eligible amendment.
- Copy exact: "No signed Agreement of Purchase and Sale on file yet." and "Conditions from the agreement accepted <d Mon yyyy>". No em dashes.
- Dates from YYYY-MM-DD string parts; Atlantic helpers from `@agent-runway/core/lib/local-date`.

## Review Focus

1. A draft APS read AFTER the signed APS (email order) must not take over or add conditions. Test in Task 2.
2. A newer signed APS that drops a condition: that condition becomes `replaced` and its alert never fires. Tests in Tasks 2 and 3.
3. A condition fulfilled under the old signed APS and repeated in the new one stays fulfilled. Test in Task 2.
4. An amendment dated before the governing agreement's acceptance never moves a deadline. Test in Task 2.
5. No co-signed APS at all: no conditions written, standard checklist plus the "No signed..." line. Tests in Tasks 2 and 3.

---

### Task 1: Reader `coSigned`, governing choice, migration

**Files:**
- Create: `apps/web/supabase/migrations/00206_governing_signed_aps.sql`
- Create: `apps/web/lib/deals/governing-agreement.ts`
- Modify: `apps/web/lib/deals/document-reader.ts`, `packages/core/types/database.ts`, `packages/core/lib/deal-documents/conditions.ts` (status type only if it enumerates statuses)
- Test: `apps/web/lib/__tests__/governing-agreement.test.ts`, `apps/web/lib/__tests__/document-reader.test.ts`, a migration text test like `deal-document-reading-migration.test.ts`

**Interfaces:**
- Produces:
  - 00206: `deal_conditions` status check becomes `('open','fulfilled','waived','replaced')` (drop/re-add `deal_conditions_status_check`; confirm the inline-check name), and `UPDATE public.deal_documents SET read_status='pending', read_attempts=0 WHERE read_status='read' AND doc_type IN ('aps','amendment')` so existing agreements get re-read.
  - `DealConditionStatus` gains `"replaced"`.
  - `documentReadingSchema` gains `coSigned: boolean` (describe: true only when both the buyer side and the seller side have signed or initialled the acceptance, or the other side's acceptance is shown; a blank signature line means false). `validateReading` keeps it only for `aps`/`amendment` (false otherwise). The prompt explains drafts, offers and counter-offers vs the accepted agreement.
  - `governing-agreement.ts`:
    - `export type AgreementCandidate = { documentId: string; type: string /* effective type */; coSigned: boolean; acceptanceDate: string | null; docDate: string | null; receivedAt: string }`
    - `export function governingAgreement(c: AgreementCandidate[]): AgreementCandidate | null` — type `aps`, coSigned, sorted by acceptanceDate (null last), then docDate, then receivedAt, latest wins.
    - `export function eligibleAmendments(c: AgreementCandidate[], governing: AgreementCandidate | null): AgreementCandidate[]` — type `amendment`, coSigned, (acceptanceDate ?? docDate) >= governing.acceptanceDate (when governing has no acceptanceDate, compare with its docDate; when the amendment has neither date, exclude), oldest first.
- [ ] Tests first: governingAgreement picks the later co-signed APS over an earlier one; ignores a later unsigned one; null when none co-signed; tie-breaks by docDate then receivedAt. eligibleAmendments excludes unsigned, earlier-dated and undated ones. validateReading keeps coSigned on aps, forces false on listing_agreement. Migration text test: status check has the four values and the re-queue UPDATE is present.
- [ ] Run focused tests (fail), implement, run (pass), tsc.
- [ ] Commit `feat(deals): reader records co-signing; one governing agreement`.

### Task 2: Read queue follows the governing agreement

**Files:**
- Modify: `apps/web/lib/deals/read-documents.ts`
- Test: `apps/web/lib/__tests__/read-documents.test.ts`

**Interfaces:**
- Consumes: `governingAgreement`, `eligibleAmendments`, `AgreementCandidate` (Task 1); stored readings on the file (`readDocumentsOnFile` already selects the reading, doc_type, doc_type_source; add `received_at`, `doc_date` if missing).
- Behaviour: after a document whose effective type is `aps` or `amendment` is read (its own row already updated), recompute for its deal file:
  1. Build candidates from every read document on the file (effective type, `reading.coSigned`, `reading.acceptanceDate`, `doc_date`, `received_at`).
  2. `governing = governingAgreement(...)`. If null: mark every non-replaced condition on the file `replaced` (they all came from unsigned or no-longer-governing documents) and stop.
  3. Write the governing APS's conditions with the existing upsert (carry rule: same kind + case-insensitive label, else the only one of that kind on both sides), setting `source_document_id` to the governing document on carried rows; keep their status.
  4. Apply eligible amendments oldest first: their conditions (upsert) and their changes (deadline moves; flags only when the amendment is the document just read, as today).
  5. Re-apply stored waivers as today.
  6. Every condition on the file whose `source_document_id` is not the governing document or an eligible amendment, and whose status is not `replaced`, becomes `replaced`.
  7. Ledger: all writes as today (part "reading").
- An APS that is not co-signed writes no conditions (step 3 only runs for the governing one).
- [ ] Tests first (Review Focus 1-5): signed APS then later-read unsigned draft → conditions unchanged, draft writes none; signed APS A (inspection, financing) then signed APS B with later acceptance (financing only) → inspection `replaced`, financing carried with source B; financing fulfilled under A stays fulfilled after B; amendment dated before B's acceptance moves nothing; only unsigned APS on file → zero conditions; existing tests updated to mark their APS readings `coSigned: true`.
- [ ] Run (fail), implement, run (pass), tsc, full suite once.
- [ ] Commit `feat(deals): conditions come from the latest co-signed agreement`.

### Task 3: Deal view and alerts

**Files:**
- Modify: `apps/web/lib/actions/deal-file-actions.ts`, `apps/web/components/deal-documents/deal-documents-sheet.tsx`, `apps/web/components/deal-documents/condition-view.ts`, `apps/web/lib/deals/condition-alerts.ts`
- Test: `apps/web/lib/__tests__/condition-view.test.ts` (or the existing helper test), `apps/web/lib/__tests__/condition-alerts.test.ts`, `apps/web/lib/__tests__/deal-file-actions-conditions.test.ts`

**Interfaces:**
- Consumes: `governingAgreement` (Task 1).
- Produces: `DealFileView` gains `governing: { documentId: string; acceptanceDate: string | null } | null`; `apsRead` becomes `governing !== null`; conditions loaded exclude `replaced`.
- Copy: header line in the Conditions folder `Conditions from the agreement accepted 11 Feb 2026` (or `Conditions from the signed agreement` when its acceptance date is unknown) with an Open button using the existing open-document action; when `governing` is null and an `aps` document is on file and read: `No signed Agreement of Purchase and Sale on file yet.`; the existing "Reading the Agreement..." line stays for pending.
- Alerts: skip conditions with status other than `open` (already) and require the source document to be the governing APS or an eligible amendment of its file (compute per file with the Task 1 functions from that file's read documents).
- [ ] Tests first: view helper texts for governing with and without date, and the no-signed line; alerts skip a condition whose source is an older signed APS; getDealFile returns governing and excludes replaced rows.
- [ ] Run (fail), implement, run (pass), tsc, eslint, full suite once.
- [ ] Commit `feat(deals): the deal shows which agreement governs`.
