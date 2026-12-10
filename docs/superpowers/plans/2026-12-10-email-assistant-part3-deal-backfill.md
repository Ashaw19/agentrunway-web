# Email Assistant Part 3: Deal Email Backfill, Document Filing, People and Discrepancy Flags: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build step 4 of the approved design: a "Find this deal's documents in my email" action on any deal that searches Andrew's Outlook, files each deal document attachment into the deal's file, creates and links "People I work with" profiles, and raises discrepancy and signing-link flags for Andrew to look at. The 10 Wasson Court sale (March 2026) is the acceptance test. These are the first writes the assistant makes; every one is recorded in the AI activity ledger.

**Architecture:** A route handler `POST /api/deals/email-backfill` (signed-in user, `maxDuration = 300`) runs a Graph `$search` for the deal's street number and name, stores the messages in `mail_messages` (reusing part 2's storage and understanding), understands each with the deal forced into the candidates, then applies three bounded writers: attachment filing (Graph attachment bytes into the private `deal-documents` bucket via `addDealDocument`, source `email`), people (`work_contacts` + `deal_parties`), and flags (`assistant_flags`). Writes run with the service-role client after the route verifies the user, and each is recorded in `ai_run_writes` (source `other`, tool name `emailAssistant`) so it shows in AI activity; people writes are undoable, document rows are not (re-type or move them in the Documents panel). The Assistant page gains a "Needs your eye" tab for open flags.

**Tech Stack:** Next.js 16 route handlers, Supabase Postgres + Storage (service role, RLS), Microsoft Graph v1.0 (`$search`, attachments `$value`, immutable ids), part 2's `understandMessage`, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-email-assistant-design.md` (approved 2026-12-10), sections 4, 5 and "Acceptance test". Parts 1 and 2 are live (#411 to #416).

## Global Constraints

- Work in `worktrees/email-assistant-part3`, branch `feat/email-assistant-part3` (from origin/main). Never checkout/reset the primary tree.
- The backfill may only: file documents, log signing events as flags, create and link People I work with, and raise flags. It must not create client contacts, timeline entries, client memory, tasks, expenses, Outlook drafts or calendar events, and must not change any deal or transaction field (discrepancies are flags only).
- It writes only to the deal it was run for. An understanding that points at a different deal is ignored for writes (counted in the summary as "belongs to another deal").
- Nothing deletes a deal document or a storage object. No Graph send path.
- Every write is recorded in `ai_run_writes` with before and after images (`source: "other"`, `tool_name: "emailAssistant"`, `tool_call_id` = the Graph message id).
- Attachments: only non-inline, allowed MIME types (the shared `ALLOWED_DEAL_DOC_MIME` in `apps/web/lib/deal-upload.ts`, with extension inference via `inferDealDocMime`), at most 50 MB; duplicates by SHA-256 are skipped by `addDealDocument`.
- Model use: Sonnet 5.5 via part 2's `understandMessage`; at most 60 understand calls per backfill run; never set `temperature`.
- Dates print with `APP_TIME_ZONE`. Migrations from `00203`, applied with Supabase MCP `apply_migration` (project `wlxkvnbncfzkmxzexgxt`) the moment written.
- Tests use made-up data only (no real names, addresses or emails). Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Web package `agentrunway-web`: run vitest/tsc inside apps/web.

## Review Focus

1. The same attachment sent in three emails is stored once; a re-run of the backfill adds nothing new.
2. An email about a different property that mentions the same street number and name (e.g. "10 Example Court" vs "10 Example Road") must not file documents into this deal.
3. A signature logo, an inline image, or a calendar invite (`.ics`) is never filed as a document.
4. A person already in People I work with (same email) is linked, not duplicated; Andrew himself is never created as a person.
5. A run that hits 60 messages or the time budget stops cleanly, reports what it did, and can be run again to continue.

---

### Task 1: Flags table and undo registration

**Files:** Create migration `apps/web/supabase/migrations/00203_assistant_flags.sql`; modify `packages/core/types/database.ts`, `packages/core/lib/ai-activity.ts` (UNDO lists); tests `apps/web/lib/__tests__/assistant-flags-migration.test.ts`, extend the existing ai-activity tests if they enumerate tables.

**Interfaces (produces):**
- `assistant_flags`: `id uuid pk`, `user_id uuid not null references auth.users on delete cascade`, `kind text not null check (kind in ('discrepancy','signing_link','unsure_match'))`, `deal_file_id uuid null references deal_files on delete set null`, `mail_message_id uuid null references mail_messages on delete set null`, `title text not null`, `details jsonb not null default '{}'`, `status text not null default 'open' check (status in ('open','dismissed'))`, `created_at`, `updated_at` + trigger; unique `(user_id, kind, mail_message_id, title)` so a re-run doesn't duplicate a flag. RLS: SELECT own; UPDATE own with WITH CHECK `user_id = auth.uid()` (the app only changes `status`); no INSERT/DELETE for authenticated; service_role SELECT/INSERT/UPDATE; anon nothing.
- Type `AssistantFlag`, `AssistantFlagKind`.
- `UNDO_TABLES` gains `work_contacts`, `deal_parties`, `assistant_flags` (check `TRIGGER_SIDE_EFFECTS_REVIEWED`/reference rules in that file and add whatever the guard tests require). `UNDO_EXCLUDED.deal_documents = "a filed document is kept for the record; change its type or move it to another deal in the deal's Documents panel"`.

- [ ] Step 1: failing migration-text test (table, checks, unique, RLS, no insert/delete policy for authenticated, grants). Step 2: RED. Step 3: write migration. Step 4: GREEN. Step 5: apply (`assistant_flags`), verify RLS and grants with SELECTs. Step 6: types + undo lists; run the core ai-activity tests and the web ledger guard tests; commit `feat(assistant): flags table, undo registration for people and flags`.

### Task 2: Graph search and attachment bytes

**Files:** Modify `apps/web/lib/microsoft/mail-client.ts`; test `apps/web/lib/__tests__/mail-client.test.ts`.

**Interfaces (produces):**
- `searchMessages(accessToken: string, query: string, opts?: { maxResults?: number /* default 250 */ }): Promise<Array<GraphMessage & { parentFolderId?: string }>>`: `GET /me/messages?$search="{query}"&$select=id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,hasAttachments,body,parentFolderId&$top=50`, headers `Prefer: outlook.body-content-type="text", IdType="ImmutableId"` and `ConsistencyLevel: eventual`; follows `@odata.nextLink` until `maxResults`. The query is wrapped in double quotes with inner quotes removed.
- `getAttachmentBytes(accessToken: string, messageId: string, attachmentId: string): Promise<{ bytes: Uint8Array; contentType: string | null }>`: `GET /me/messages/{id}/attachments/{aid}/$value` with `Prefer: IdType="ImmutableId"`; throws with `status` on non-2xx; refuses (throws) when the response is larger than 50 MB (check `content-length` first, then the buffer).

- [ ] Steps: failing tests (URL, quoting of a query containing a double quote, nextLink paging stops at maxResults, headers, `$value` URL, 50 MB refusal, 404 throws with status) → implement → GREEN → commit `feat(mail): Graph search and attachment download`.

### Task 3: Assistant write recorder

**Files:** Create `apps/web/lib/mail/assistant-writes.ts`; test `apps/web/lib/__tests__/assistant-writes.test.ts`.

**Interfaces (produces):**
- `type AssistantWrite = { table: "deal_documents" | "deal_files" | "work_contacts" | "deal_parties" | "assistant_flags"; rowId: string; action: "insert" | "update"; before: Record<string, unknown> | null; after: Record<string, unknown> }`
- `recordAssistantWrites(admin: SupabaseClient, userId: string, messageGraphId: string, writes: AssistantWrite[]): Promise<void>`: inserts one `ai_run_writes` row per write with `source: "other"`, `tool_name: "emailAssistant"`, `tool_call_id: messageGraphId`, `seq` in order, `outcome: "ok"`, `ai_run_id` = the latest `ai_runs` id for this user with feature `mail-understanding` created in the last 10 minutes if any (else null), `irreversible_reason` = the `UNDO_EXCLUDED.deal_documents` text for `deal_documents` rows and null otherwise. Uses `redactRow` from core for images. Never throws (logs), like `write-ledger.ts`.

- [ ] Steps: failing tests with a fake admin (rows shaped right, seq order, irreversible text on documents, a failing insert doesn't throw) → implement → GREEN → commit `feat(assistant): record assistant writes in the AI ledger`.

### Task 4: File attachments into a deal

**Files:** Create `apps/web/lib/mail/file-attachments.ts`; test `apps/web/lib/__tests__/file-attachments.test.ts`.

**Interfaces:**
- Consumes: `getAttachmentBytes` (Task 2), `dealDocumentPath`, `addDealDocument`, `getOrCreateDealFile` (core `deal-documents/deal-files`), `inferDealDocMime`, `ALLOWED_DEAL_DOC_MIME`, `MAX_DEAL_DOC_BYTES` (`apps/web/lib/deal-upload.ts`), `recordAssistantWrites` (Task 3).
- Produces: `fileEmailAttachments(deps: { admin; graph: { getAttachmentBytes }; accessToken: string }, input: { userId: string; dealRef: DealRef; message: { graph_id: string; received_at: string; attachments: MailAttachmentMeta[] }; documents: { attachmentName: string; docType: string }[] }): Promise<{ filed: number; duplicates: number; skipped: Array<{ name: string; reason: "inline" | "type" | "size" | "not_found" | "download_failed" }> }>`. For each understood document: find the attachment by exact name (non-inline only), check type and size, download, SHA-256 (Node crypto), upload to `deal-documents` at `dealDocumentPath(userId, dealFileId, sha, name)` with `upsert: false` (an "already exists" error counts as stored), then `addDealDocument(admin, userId, { dealFileId, docType, fileName, storagePath, mimeType, sizeBytes, sha256, source: "email", sourceMessageId: graph_id, receivedAt: received_at })`; record a write only when a new row was inserted (and for a newly created deal file).

- [ ] Steps: failing tests with fakes (filed; same bytes twice → 1 filed + 1 duplicate; inline logo skipped; `.ics` skipped as type; 60 MB skipped as size; name not in attachments → not_found; download 404 → download_failed and the rest continue) → implement → GREEN → commit `feat(assistant): file email attachments into the deal`.

### Task 5: People from email

**Files:** Create `apps/web/lib/mail/people-from-email.ts`; test `apps/web/lib/__tests__/people-from-email.test.ts`.

**Interfaces:**
- Consumes `findWorkContactMatch` and `WORK_CONTACT_ROLES` (`apps/web/lib/work-contacts.ts`), `recordAssistantWrites`.
- Produces `linkPeopleFromEmail(deps: { admin }, input: { userId: string; dealFileId: string; ownAddresses: string[]; understanding: MailUnderstanding; message: { from_address: string | null; from_name: string | null; graph_id: string } }): Promise<{ created: number; linked: number }>`. Role map from `senderRole`: `co_op_agent→co_op_agent`, `lawyer→lawyer`, `lender→lender`, `mortgage_broker→mortgage_broker`, `brokerage_admin→brokerage_admin`, `inspector→inspector`, `appraiser→appraiser`, `contractor→contractor`; any other role creates nobody. The person is the matched work contact, else `newPerson` (name required), else the sender (from_name/from_address). Never Andrew (`ownAddresses`) and never a matched client. Upsert by `findWorkContactMatch` against the user's work contacts; fill a blank company/phone on an existing profile only when empty; insert `deal_parties (deal_file_id, work_contact_id, role)` ignoring the unique conflict. Record each insert/update.

- [ ] Steps: failing tests (new lawyer created and linked; existing contact by email linked not duplicated; Andrew's own address never created; a client sender creates nobody; `personal` role creates nobody; second run links nothing new) → implement → GREEN → commit `feat(assistant): people I work with from email`.

### Task 6: Discrepancy and signing flags (pure + writer)

**Files:** Create `apps/web/lib/mail/deal-flags.ts`; test `apps/web/lib/__tests__/deal-flags.test.ts`.

**Interfaces:**
- `dealDiscrepancies(deal: { kind: "transaction"; date: string | null; salePrice: number | null } | { kind: "pipeline"; expectedCloseDate: string | null; estimatedPrice: number | null }, facts: MailUnderstanding["facts"], emailDate: string): Array<{ title: string; details: { field: string; inAgentRunway: string | null; inEmail: string; quote: string } }>`: a `closing_date` fact that differs from the deal's date, or a `price` fact (parsed to a number) that differs from the deal's price by more than $1, produces one entry. Titles in plain words, e.g. "Closing date differs: Agent Runway has 23 Mar 2026, the email says 24 Mar 2026" (dates formatted in `APP_TIME_ZONE`, `d MMM yyyy`).
- `signingFlag(u: MailUnderstanding, filedCount: number): { title: string; details: { documentName: string; signedBy: string[] } } | null`: a `signingNotice` with no attachment filed from that message gives "Signed copy of {documentName} is only available through the link in the email".
- `raiseFlags(deps: { admin }, input: { userId; dealFileId; mailMessageId; messageGraphId; flags: Array<{ kind; title; details }> }): Promise<number>`: inserts into `assistant_flags` ignoring the unique conflict, records writes, returns the count inserted.

- [ ] Steps: failing tests (closing date differs → one flag with the right title; same date → none; price within $1 → none; a signing notice with 0 filed → flag; with 1 filed → none; re-raising the same flag inserts nothing) → implement → GREEN → commit `feat(assistant): discrepancy and signing flags`.

### Task 7: The backfill route and the button

**Files:** Create `apps/web/app/api/deals/email-backfill/route.ts`, `apps/web/lib/mail/deal-backfill.ts`; test `apps/web/lib/__tests__/deal-backfill.test.ts`. Modify `apps/web/components/deal-documents/deal-documents-sheet.tsx` (a "Find documents in my email" button and a result line).

**Interfaces:**
- `dealSearchQuery(address: string): string | null`: leading number + first street word ("10 Example Court" → "10 Example"); null when no leading number.
- `runDealBackfill(deps: { admin; graph: { searchMessages; listAttachments; getAttachmentBytes }; understand; now }, input: { userId; accessToken; dealRef: DealRef; ownAddresses: string[]; deadlineMs: number }): Promise<{ found: number; processed: number; filed: number; duplicates: number; peopleCreated: number; peopleLinked: number; flags: number; otherDeal: number; skipped: number; partial: boolean }>`:
  1. Load the deal (transaction: address, date, sale_price, client_name; pipeline: address, expected_close_date, estimated_price, client_name) and its deal file (`getOrCreateDealFile`).
  2. `searchMessages(dealSearchQuery(address))`; keep messages whose subject or body matches the same `\bN\s+Word\b` test as `matchCandidates`; window: for a transaction, `date − 150 days` to `date + 60 days`; for a pipeline deal, the last 180 days.
  3. Store each in `mail_messages` (folder `sent` when from is an own address, else `inbox`; status `pending`; skip graph ids already stored but still process them if their understanding is missing), list attachments, apply part 2's `skipReason` (still skip newsletters and own alerts).
  4. Understand at most 60 messages (oldest first), with candidates `{ clients: matched, workContacts: matched, deals: [this deal] }` plus directory names; save the understanding as part 2 does.
  5. For each understanding whose `deal` is this deal (or null while this deal is the only candidate): `fileEmailAttachments`, `linkPeopleFromEmail`, `raiseFlags` (discrepancies + signing). Otherwise count `otherDeal`.
  6. Stop starting new work after `deadlineMs`; set `partial`.
- Route: POST `{ pipelineDealId } | { transactionId }`; signed-in user via the server client; load the user's Microsoft connection with the admin client filtered by that user id; refresh and persist the token as the mail-sync route does; `maxDuration = 300`; deadline `now + 240 s`; returns the summary JSON. 400 when there's no Outlook connection ("Connect Outlook in Settings first").
- Sheet: button "Find documents in my email" under the checklist header; while running shows "Searching your email for this deal…"; then a line like "Found 28 emails. Filed 7 documents (2 already on file). Added 3 people. 2 things need your eye on the Assistant page." and reloads the file. Run again continues where it stopped.

- [ ] Steps: failing tests for `dealSearchQuery` and `runDealBackfill` with fakes (a "10 Example Road" email is excluded for a "10 Example Court" deal; an understanding for another deal writes nothing and counts otherDeal; re-run files nothing new; 60-message cap and deadline set `partial`; a client-only email files its attachment when understood to this deal) → implement → GREEN; button + route; tsc → commit `feat(assistant): find a deal's documents in email`.

### Task 8: "Needs your eye" on the Assistant page

**Files:** Modify `apps/web/app/(app)/assistant/assistant-content.tsx`, `apps/web/lib/actions/mail-review-actions.ts`; test `apps/web/lib/__tests__/mail-review.test.ts`.

**Interfaces:** `listOpenFlags(): Promise<ActionResult<{ flags: Array<{ id; kind; title; details; dealAddress: string | null; createdAt }> }>>` and `dismissFlag(id: string): Promise<ActionResult>` (updates `status` to `dismissed` with the user's client). A first tab "Needs your eye ({n})" listing open flags, each with its deal address, the title, the email's quote (for discrepancies) and a "Done" button that dismisses it. Kinds in words: "Dates or prices don't match", "Signed copy only by link", "Not sure which deal".

- [ ] Steps: unit test for the kind labels; build; browser check with a throwaway demo route (made-up data), delete it; commit `feat(assistant): needs your eye`.

### Task 9: Ship and run the acceptance test

- [ ] Full checks (`tsc`, `pnpm turbo test`, `next build`); push; PR; checks; merge; wait for deploy.
- [ ] Andrew opens the 10 Wasson Court transaction's Documents panel and presses "Find documents in my email". The controller then verifies by shape only (counts, doc types and folders, flags titles; no document contents read) against the local test note `email-assistant-acceptance-test-note.md`: documents filed into the expected folders and stored once; people created for the co-op agent, the seller's lawyer and the brokerage admin and linked; a closing-date discrepancy flag raised (AR 23 Mar vs lawyer 24 Mar) and no field changed; signing-link flags for link-only notices; no writes to any other deal; every write visible in AI activity.
- [ ] SR&ED entry appended to `sred-entry-YYYY-MM-DD.md`.
