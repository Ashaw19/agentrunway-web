# Email Assistant Part 1: Outlook Connection, Phone Alerts, Deal Files and People I Work With: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build steps 1 and 2 of the approved design: AR's Microsoft sign-in can read mail and save drafts (never send), AR can put an alert on an "Agent Runway" Outlook calendar that pops up on Andrew's iPhone, and every deal gets a document space with a New Brunswick checklist plus profiles for the people Andrew works with.

**Architecture:** Extend the existing Microsoft OAuth (`apps/web/lib/microsoft/*`) and calendar client. A new `deal_files` hub row per deal (pipeline deal and/or transaction) owns documents, parties and property flags, so documents follow a deal from pipeline to close. Checklist logic is pure code in `packages/core` so the phone app and the later email pipeline reuse it.

**Tech Stack:** Next.js 16 (App Router, server actions), Supabase Postgres + Storage with RLS, Microsoft Graph v1.0, Vitest, TypeScript.

**Spec:** `docs/superpowers/specs/2026-12-10-email-assistant-design.md` (approved by Andrew 2026-12-10). Later parts (mail intake, understanding, writes, drafts, morning list) get their own plans.

## Global Constraints

- Work in `worktrees/email-assistant-design`, branch `feat/email-assistant-part1` cut from `docs/email-assistant-design`. Never checkout/reset the primary tree.
- AR must not be able to send email: `Mail.Send` leaves `MS_SCOPES`; no code calls Graph `/sendMail` or `/send`.
- Nothing in this part deletes a deal document: no DELETE policy on `deal_documents` or the `deal-documents` bucket. Retention is at least 7 years after the trade.
- Dates and times print with `timeZone: APP_TIME_ZONE` (Atlantic); alert events use Graph time zone `"Atlantic Standard Time"`.
- Migrations are numbered after `00193`; run each against production with the Supabase MCP `apply_migration` the moment it's written (project `wlxkvnbncfzkmxzexgxt`), then commit the file.
- Tests use made-up data only. No real client names, emails or addresses in code, tests or fixtures.
- Web tests live in `apps/web/lib/__tests__/*.test.ts`; core tests in `packages/core/lib/__tests__/*.test.ts`.
- User-facing copy: plain, no em dashes, no marketing adjectives. New strings in English only for web (phone strings, when added later, are en + fr-CA only).
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; PR bodies end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`. Turn on auto-merge per PR (`gh pr merge --auto --squash`) only after checks pass and the change is verified.

## Review Focus

1. A phone number typed any way ("(506) 650-1242", "506.650.1242", "+1 506 650 1242") must produce a working `sms:` link; text with `&`, `#`, line breaks or emoji must survive the link intact.
2. The same PDF arriving twice (two emails, or uploaded then emailed) must be stored once per deal, not twice.
3. A file name with spaces, accents, slashes or `..` must never escape the user's storage folder or break the upload.
4. A pipeline deal recorded as closed must keep its documents and parties on the resulting transaction (no orphaned files).
5. "Agent Runway" calendar lookup must not create a second calendar when one already exists, including when Andrew renames nothing but the name differs only in case.

---

### Task 1: Mail permissions without send, and the Outlook card in Settings

**Files:**
- Modify: `apps/web/lib/microsoft/oauth-config.ts`
- Modify: `apps/web/app/(app)/settings/settings-content.tsx` (Microsoft card currently behind `SHOW_OTHER_EMAIL_PROVIDERS_CARD`, around line 2504)
- Test: `apps/web/lib/__tests__/microsoft-scopes.test.ts`

**Interfaces:**
- Produces: `MS_SCOPES` = `"openid email offline_access User.Read Mail.ReadWrite Calendars.ReadWrite"`.

- [ ] **Step 1: Write the failing test** `microsoft-scopes.test.ts`: `MS_SCOPES.split(" ")` contains `Mail.ReadWrite`, `Calendars.ReadWrite`, `offline_access`, `User.Read`; does not contain `Mail.Send` or `Mail.Send.Shared`. A second test greps `apps/web/lib` and `apps/web/app` source (read files with `fs`, skip `__tests__`) for `/sendMail` and `graph.microsoft.com/v1.0/me/messages/` followed by `/send` and expects zero matches.
- [ ] **Step 2: Run** `pnpm --filter web exec vitest run lib/__tests__/microsoft-scopes.test.ts`. Expected: FAIL (Mail.Send present, Mail.ReadWrite missing).
- [ ] **Step 3: Change `MS_SCOPES`** to the value above.
- [ ] **Step 4: Settings card.** Render the Microsoft block on its own card titled "Outlook" (description: "Agent Runway reads your Outlook mail, files what matters, and saves reply drafts for you to send. It never sends email."), shown always; keep the SMTP block hidden behind the existing flag. Existing connect/disconnect routes and toasts are reused unchanged. Show "Connected as {email}" when `msConn` exists, plus a "Send a test alert to my phone" button (wired in Task 2).
- [ ] **Step 5: Run** the test: PASS. Run `pnpm --filter web exec tsc --noEmit`: clean.
- [ ] **Step 6: Commit** `feat(outlook): read and draft permissions, no send; Outlook card in settings`.

### Task 2: "Agent Runway" alert calendar and phone alerts

**Files:**
- Create: `apps/web/lib/microsoft/alert-calendar.ts`
- Create: `apps/web/app/api/microsoft/alerts/test/route.ts`
- Create migration: `apps/web/supabase/migrations/00194_email_connection_alert_calendar.sql` (adds `alert_calendar_id text null` to `email_connections`)
- Modify: `apps/web/app/(app)/settings/settings-content.tsx` (test button)
- Test: `apps/web/lib/__tests__/alert-calendar.test.ts`

**Interfaces:**
- Consumes: `getValidMicrosoftToken(conn)` from `lib/microsoft/token-manager.ts`; `OutlookEventInput`, `OutlookCalendarEvent` from `lib/microsoft/calendar-client.ts`.
- Produces:
  - `ALERT_CALENDAR_NAME = "Agent Runway"`
  - `interface AlertInput { at: Date; title: string; what: string; draftText?: string; textTo?: { name: string; phone: string }; draftWebLink?: string; arUrl?: string }`
  - `toE164(phone: string): string | null` (North American numbers to `+1XXXXXXXXXX`; null when not 10 or 11 digits)
  - `smsLink(phone: string, body: string): string | null` → `sms:+15065550123&body=<encodeURIComponent(body)>`
  - `buildAlertEvent(input: AlertInput): OutlookEventInput` (start `at`, end `at + 15 min`, `isReminderOn: true`, `reminderMinutesBeforeStart: 0`, `showAs: "free"`, timeZone `"Atlantic Standard Time"`, HTML body with `what`, the draft in a `<blockquote>`, a "Text {name}" link when `textTo`, an "Open the draft in Outlook" link when `draftWebLink`, an "Open in Agent Runway" link when `arUrl`; all interpolated text HTML-escaped)
  - `ensureAlertCalendar(accessToken: string): Promise<string>` (GET `/me/calendars?$select=id,name`, case-insensitive name match, else POST `{ name: ALERT_CALENDAR_NAME }`; returns id)
  - `createAlert(accessToken: string, calendarId: string, input: AlertInput): Promise<OutlookCalendarEvent>` (POST `/me/calendars/{id}/events`)
  - `deleteAlert(accessToken: string, calendarId: string, eventId: string): Promise<void>`

- [ ] **Step 1: Write failing tests** in `alert-calendar.test.ts`:
  - `toE164("(506) 650-0123")`, `toE164("506.650.0123")`, `toE164("+1 506 650 0123")`, `toE164("15066500123")` all equal `"+15066500123"`; `toE164("650-0123")` is `null`.
  - `smsLink("(506) 650-0123", "Hi Pat & family, how was the game? #1\nTalk soon 🏀")` equals `"sms:+15066500123&body=" + encodeURIComponent(<same text>)`.
  - `buildAlertEvent({ at: new Date("2026-12-14T13:00:00Z"), title: "Text Pat: how was the tournament?", what: "Pat's son had a tournament this weekend.", draftText: "Hi Pat <3", textTo: { name: "Pat", phone: "5066500123" } })`: `subject` equals the title; `isReminderOn` true; `reminderMinutesBeforeStart` 0; `showAs` "free"; end minus start is 15 minutes; `body.contentType` "html"; body contains `Hi Pat &lt;3` and `sms:+15066500123&amp;body=` (HTML-escaped href) and does not contain `<3`.
  - `ensureAlertCalendar` with a mocked `fetch` returning `[{ id: "c1", name: "agent runway" }]` returns `"c1"` and makes no POST; with `[]` it POSTs once and returns the new id.
- [ ] **Step 2: Run** `pnpm --filter web exec vitest run lib/__tests__/alert-calendar.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `alert-calendar.ts` with the signatures above. Extend `OutlookEventInput` in `calendar-client.ts` with optional `isReminderOn`, `reminderMinutesBeforeStart`, `showAs` if missing.
- [ ] **Step 4: Run** the tests: PASS.
- [ ] **Step 5: Migration 00194**: `ALTER TABLE email_connections ADD COLUMN IF NOT EXISTS alert_calendar_id text;` Apply with Supabase MCP `apply_migration`, then confirm with `select column_name from information_schema.columns where table_name='email_connections' and column_name='alert_calendar_id'`.
- [ ] **Step 6: Route** `POST /api/microsoft/alerts/test`: signed-in user only (`createClient()` + `getUser()`); load the user's `provider='microsoft'` connection; get a token (persist refreshed tokens the way `api/microsoft/calendar/sync/route.ts` does); `ensureAlertCalendar` and save the id on the connection if it changed; `createAlert` at now + 2 minutes, title "Agent Runway test alert", what "If this popped up on your phone, alerts work."; return `{ ok: true, eventId, at }`. 400 when no Microsoft connection; 502 with Graph's status text on Graph errors.
- [ ] **Step 7: Wire the Settings button** to the route; toast "Test alert set for {time}. It should pop up on your phone in about 2 minutes." (time printed with `APP_TIME_ZONE`).
- [ ] **Step 8:** typecheck clean; commit `feat(outlook): Agent Runway alert calendar and phone test alert`.

### Task 3: Deal files schema and storage

**Files:**
- Create migration: `apps/web/supabase/migrations/00195_deal_files_documents_people.sql`
- Modify: `packages/core/types/database.ts` (row types)
- Test: `apps/web/lib/__tests__/deal-files-migration.test.ts`

**Interfaces:**
- Produces tables (all with `user_id uuid not null references auth.users on delete cascade`, `created_at`, `updated_at` + trigger, RLS `user_id = auth.uid()` for SELECT/INSERT/UPDATE, no DELETE policy unless stated):
  - `deal_files`: `id`, `pipeline_deal_id uuid null references pipeline_deals on delete set null`, `transaction_id uuid null references transactions on delete set null`, `rural bool not null default false`, `condo bool not null default false`, `new_construction bool not null default false`, `not_needed text[] not null default '{}'`; check at least one deal id not null; unique partial indexes on `(user_id, pipeline_deal_id)` and `(user_id, transaction_id)` where not null.
  - `deal_documents`: `id`, `deal_file_id uuid not null references deal_files`, `doc_type text not null` (checked in code, not SQL, so new types need no migration), `file_name text not null`, `storage_path text not null`, `mime_type text`, `size_bytes bigint`, `content_sha256 text not null`, `source text not null check (source in ('manual','email'))`, `source_message_id text null`, `received_at timestamptz not null default now()`; unique `(deal_file_id, content_sha256)`.
  - `work_contacts`: `id`, `name text not null`, `role text not null check (role in ('inspector','lender','mortgage_broker','lawyer','co_op_agent','brokerage_admin','appraiser','contractor','other'))`, `company text`, `email text`, `phone text`, `notes text`; unique partial index `(user_id, lower(email))` where email not null. DELETE policy allowed (Andrew can remove a profile).
  - `deal_parties`: `id`, `deal_file_id uuid not null references deal_files`, `work_contact_id uuid not null references work_contacts on delete cascade`, `role text not null` (same values as above); unique `(deal_file_id, work_contact_id, role)`. DELETE policy allowed.
  - Storage bucket `deal-documents`: private, 50 MB, MIME types as `corp-documents` plus `image/heic`; policies INSERT/SELECT path-scoped to `auth.uid()` first folder segment, no DELETE.
  - Add `deal_files`, `deal_documents`, `work_contacts`, `deal_parties` to the sandbox guard list the way migration 00067 does for other user tables, if that pattern is still enforced (check `00160`).

- [ ] **Step 1: Write the failing test** `deal-files-migration.test.ts`: reads the migration file text and asserts it contains `create table if not exists deal_files`, `deal_documents`, `work_contacts`, `deal_parties`, `enable row level security` four times, `'deal-documents'` with `false` public flag, and contains no `for delete` policy on `deal_documents` or on `storage.objects` for `deal-documents`.
- [ ] **Step 2: Run** it: FAIL (file missing).
- [ ] **Step 3: Write the migration** per the Interfaces block.
- [ ] **Step 4: Run** the test: PASS.
- [ ] **Step 5: Apply** with Supabase MCP `apply_migration`; verify with `select tablename, rowsecurity from pg_tables where tablename in ('deal_files','deal_documents','work_contacts','deal_parties')` (all true) and `select id, public from storage.buckets where id='deal-documents'` (public false). Run Supabase `get_advisors` (security) and fix anything it flags on these tables.
- [ ] **Step 6: Add row types** `DealFile`, `DealDocument`, `WorkContact`, `DealParty`, `WorkContactRole` to `packages/core/types/database.ts`.
- [ ] **Step 7: Commit** `feat(deals): deal files, documents, people I work with (schema)`.

### Task 4: New Brunswick deal checklist (core)

**Files:**
- Create: `packages/core/lib/deal-documents/checklist.ts`
- Test: `packages/core/lib/__tests__/deal-checklist.test.ts`

**Interfaces:**
- Produces:
  - `type DealFolder = "client_agency" | "property" | "offers" | "conditions" | "money" | "closing" | "showings"`; `DEAL_FOLDERS: { id: DealFolder; label: string }[]` in that order with labels "Client and agency", "Property", "Offers", "Conditions", "Money", "Closing", "Showings and feedback".
  - `type ChecklistSide = "listing" | "buyer" | "both"`; `sideFromDeal(side: "buyer" | "seller" | "both"): ChecklistSide` (seller → listing).
  - `interface DocTypeDef { id: string; label: string; folder: DealFolder; sides: ChecklistSide[]; when?: "rural" | "condo" | "new_construction"; required: boolean }` and `DOC_TYPES: DocTypeDef[]`, plus `OTHER_DOC_TYPE = "other"` (folder chosen by the user).
  - `checklistFor(opts: { side: ChecklistSide; rural: boolean; condo: boolean; newConstruction: boolean }): DocTypeDef[]`
  - `checklistStatus(items: DocTypeDef[], docTypesPresent: string[], notNeeded: string[]): { item: DocTypeDef; status: "present" | "missing" | "not_needed" }[]`
  - `docTypeLabel(id: string): string`
- Doc type ids and labels (copy exactly; folder in brackets; side L = listing, B = buyer, both = L and B):
  - [client_agency] `working_with_realtor` "Working with a REALTOR® form" both; `listing_agreement` "Listing Agreement" L; `mere_posting_agreement` "Mere Posting Listing Agreement" L (required false); `seller_fee_agreement` "Seller fee agreement" L (required false); `buyer_agency_agreement` "Buyer Agency Agreement" B; `dual_agency_agreement` "Dual Agency Agreement" both (required false); `interest_disclosure` "Interest disclosure (s.38)" both (required false); `fintrac_id` "FINTRAC identification record" both; `fintrac_third_party_pep` "FINTRAC third-party and PEP checks" both.
  - [property] `rpds` "Residential Property Disclosure Statement" L; `mls_data_sheet` "MLS® data sheet" L; `planet_printout` "SNB PLANET printout (PID, assessment)" both; `survey` "Survey or surveyor's certificate" both (required false); `items_list` "Items included or excluded" both (required false); `well_record` "Well record" both rural (required false); `oil_tank` "Oil tank details" both rural (required false); `estoppel_certificate` "Estoppel Certificate (Form 14)" both condo; `condo_declaration_bylaws` "Condo declaration, bylaws and rules" both condo; `condo_financials` "Condo budget, reserve fund study and minutes" both condo (required false); `builder_agreement` "Builder purchase agreement" both new_construction; `new_home_warranty` "New home warranty certificate" both new_construction (required false).
  - [offers] `offer` "Offer or counter-offer" both; `aps` "Agreement of Purchase and Sale" both; `amendment` "Amendment" both (required false).
  - [conditions] `fulfillment_waiver` "Fulfillment and/or Waiver" both; `home_inspection` "Home inspection report" B (required false); `appraisal` "Appraisal" B (required false); `mortgage_commitment` "Mortgage commitment" B (required false); `insurance` "Insurance binder" B (required false); `water_test` "Water potability test" both rural; `septic_inspection` "Septic inspection" both rural (required false); `wett` "WETT inspection" both rural (required false); `radon` "Radon test" both rural (required false).
  - [money] `deposit_receipt` "Deposit receipt" both; `fintrac_receipt_of_funds` "FINTRAC receipt of funds record" both (required false); `sales_record_sheet` "Sales record / trade record sheet" both; `commission_statement` "Commission statement" both.
  - [closing] `lawyer_contact` "Lawyer details" both (required false); `statement_of_adjustments` "Statement of adjustments" both (required false); `closing_confirmation` "Closing confirmation" both (required false).
  - [showings] `showing_feedback` "Showing feedback" L (required false).

- [ ] **Step 1: Write failing tests:**
  - `checklistFor({side:"listing", rural:false, condo:false, newConstruction:false})` ids include `listing_agreement`, `rpds`, `aps`, `commission_statement`; exclude `buyer_agency_agreement`, `water_test`, `estoppel_certificate`.
  - `side:"buyer"` includes `buyer_agency_agreement`, `home_inspection`; excludes `listing_agreement`, `rpds`.
  - `side:"both"` includes both `listing_agreement` and `buyer_agency_agreement`.
  - `rural:true` adds exactly `well_record`, `oil_tank`, `water_test`, `septic_inspection`, `wett`, `radon`; `condo:true` adds `estoppel_certificate`, `condo_declaration_bylaws`, `condo_financials`.
  - every `DOC_TYPES` id is unique and every folder is in `DEAL_FOLDERS`.
  - `checklistStatus` marks `aps` present when `["aps"]` given, `rpds` not_needed when in `notNeeded`, others missing; output order follows `DEAL_FOLDERS` then `DOC_TYPES` order.
  - `sideFromDeal("seller")` is `"listing"`.
- [ ] **Step 2: Run** `pnpm --filter @agent-runway/core exec vitest run lib/__tests__/deal-checklist.test.ts` (check the package name in `packages/core/package.json`): FAIL.
- [ ] **Step 3: Implement** `checklist.ts` (data plus three small functions; no imports outside packages/core).
- [ ] **Step 4: Run**: PASS.
- [ ] **Step 5: Commit** `feat(deals): New Brunswick deal document checklist`.

### Task 5: Deal file actions, upload and close hand-off

**Files:**
- Create: `packages/core/lib/deal-documents/deal-files.ts` (pure helpers + writers taking a `DbClient`, same style as `record-writers.ts`)
- Create: `apps/web/lib/actions/deal-file-actions.ts` (server actions)
- Create: `apps/web/app/api/deal-documents/upload/route.ts`
- Modify: `packages/core/lib/record-pipeline-deal-close.ts` (link the deal file to the new transaction)
- Test: `packages/core/lib/__tests__/deal-files.test.ts`

**Interfaces:**
- Consumes: Task 3 tables, Task 4 `checklistFor`, `checklistStatus`, `sideFromDeal`.
- Produces (core):
  - `type DealRef = { pipelineDealId: string } | { transactionId: string }`
  - `safeStorageName(fileName: string): string` (strip directories and `..`, keep letters, digits, `.`, `-`, `_`, replace the rest with `-`, collapse repeats, max 120 chars, keep the extension; never empty, falls back to `"document"`)
  - `dealDocumentPath(userId: string, dealFileId: string, sha256: string, fileName: string): string` → `${userId}/${dealFileId}/${sha256.slice(0,16)}-${safeStorageName(fileName)}`
  - `getOrCreateDealFile(db: DbClient, userId: string, ref: DealRef): Promise<DealFile>`
  - `addDealDocument(db, userId, args: { dealFileId: string; docType: string; fileName: string; storagePath: string; mimeType: string | null; sizeBytes: number; sha256: string; source: "manual" | "email"; sourceMessageId?: string; receivedAt?: string }): Promise<{ document: DealDocument; duplicate: boolean }>` (on unique violation of `(deal_file_id, content_sha256)` returns the existing row with `duplicate: true`)
  - `linkDealFileToTransaction(db, userId, pipelineDealId: string, transactionId: string): Promise<void>` (sets `transaction_id` on the pipeline deal's file; if the transaction already has its own file, moves that file's documents and parties to the pipeline deal's file, then deletes nothing)
- Produces (web server actions, all require the signed-in user): `getDealFile(ref)`, returning `{ file, documents, parties, checklist }`; `setDealDocType(documentId, docType)`; `moveDealDocument(documentId, toRef)`; `setNotNeeded(dealFileId, docType, notNeeded: boolean)`; `setPropertyFlags(dealFileId, flags)`; `getDocumentUrl(documentId)` (signed URL, 10 minutes).
- Upload route `POST /api/deal-documents/upload` (multipart: `file`, `docType`, and `pipelineDealId` or `transactionId`): 50 MB cap, MIME allow-list as the bucket, sha256 computed server-side, storage upload with `upsert: false` (an existing object at the same path counts as success), then `addDealDocument`. Returns `{ document, duplicate }`.

- [ ] **Step 1: Write failing tests** (`deal-files.test.ts`, fake `DbClient` built like the fakes in `packages/core/lib/__tests__/ai-ledger-fixtures.ts`):
  - `safeStorageName("../../etc/passwd")` is `"passwd"`; `safeStorageName("Offer – Pat Café (signed).pdf")` ends with `.pdf` and matches `/^[A-Za-z0-9._-]+$/`; `safeStorageName("")` is `"document"`; a 300-character name yields length ≤ 120 and keeps `.pdf`.
  - `dealDocumentPath("u1","f1","abcdef0123456789ff","a b.pdf")` is `"u1/f1/abcdef0123456789-a-b.pdf"`.
  - `addDealDocument` twice with the same sha256 and deal file returns `duplicate: true` the second time and the fake holds one row.
  - `getOrCreateDealFile` called twice for the same `pipelineDealId` returns the same id.
  - `linkDealFileToTransaction`: documents attached to the pipeline deal's file are reachable via the transaction ref afterwards; when the transaction had its own file with one document, both documents end up on one file.
- [ ] **Step 2: Run** them: FAIL.
- [ ] **Step 3: Implement** core helpers and writers.
- [ ] **Step 4: Run**: PASS.
- [ ] **Step 5: Hook the close:** in `recordPipelineDealClose`, after the transaction is written with `pipeline_deal_id`, call `linkDealFileToTransaction` (a failure is logged and does not fail the close). Add a test in the existing `record-pipeline-deal-close` test file (find it with `grep -rl recordPipelineDealClose packages/core/lib/__tests__`) asserting the link call happens.
- [ ] **Step 6: Implement** server actions and the upload route per Interfaces; `pnpm --filter web exec tsc --noEmit` clean.
- [ ] **Step 7: Commit** `feat(deals): deal file actions, uploads with duplicate check, files follow a deal to close`.

### Task 6: Deal documents panel on web

**Files:**
- Create: `apps/web/components/deal-documents/deal-documents-sheet.tsx`
- Modify: `apps/web/app/(app)/transactions/transactions-content.tsx` (a "Documents" button per transaction row)
- Modify: `apps/web/app/(app)/pipeline/components/opportunity-card.tsx` (a "Documents" button)
- Create (throwaway, not committed): a local `/demo` route with made-up rows for the browser check, per the memory note `reference_preview_signed_in_page_locally`.

**Interfaces:**
- Consumes: Task 5 server actions and upload route, Task 4 `DEAL_FOLDERS`, `docTypeLabel`.
- Produces: `<DealDocumentsSheet dealRef={DealRef} title={string} open onOpenChange />`.

Behaviour: a side sheet titled with the address and "{present} of {required} on file". Property toggles (Rural, Condo, New construction). One section per folder in `DEAL_FOLDERS` order; each checklist item shows a status (on file, missing, not needed) and its documents (name, date received, source "Email" or "Uploaded", Open). Missing items show "Upload" and "Not needed". A drop zone and file picker (`accept="application/pdf,image/*,.doc,.docx"`, `capture` unset so phones offer camera or files) upload with a doc type picker that defaults to the item clicked, or "Other". A document can be changed to another type or moved to another deal. No delete button. A duplicate upload shows "Already on file".

- [ ] **Step 1:** Build the sheet and the two buttons.
- [ ] **Step 2:** Browser check on a local dev server with the throwaway `/demo` route and made-up data: upload a PDF, upload the same PDF again (shows "Already on file"), toggle Rural (rural items appear), mark an item Not needed, open a document. Take screenshots at desktop and 375 px width. Delete the `/demo` route before committing.
- [ ] **Step 3:** `tsc --noEmit` and `next lint` clean; commit `feat(deals): documents panel on transactions and pipeline`.

### Task 7: People I work with

**Files:**
- Create: `apps/web/app/(app)/people/page.tsx` and `people-content.tsx`
- Create: `apps/web/lib/actions/work-contact-actions.ts`
- Modify: `apps/web/components/sidebar-nav.tsx` (item "People I work with", href `/people`, after CRM)
- Modify: `apps/web/components/deal-documents/deal-documents-sheet.tsx` (a "People on this deal" section)
- Test: `apps/web/lib/__tests__/work-contacts.test.ts`

**Interfaces:**
- Produces: `WORK_CONTACT_ROLES: { id: WorkContactRole; label: string }[]` with labels "Inspector", "Lender", "Mortgage broker", "Lawyer", "Other agent", "Brokerage admin", "Appraiser", "Contractor", "Other"; server actions `listWorkContacts(query?: string, role?: WorkContactRole)`, `saveWorkContact(input)`, `deleteWorkContact(id)`, `addDealParty(dealFileId, workContactId, role)`, `removeDealParty(id)`, `dealsForWorkContact(id)` (returns address, side, stage or status, and the role on that deal).
- `findWorkContactMatch(contacts: WorkContact[], email: string | null, name: string): WorkContact | null` (email match case-insensitive first, then exact name match ignoring case and extra spaces); later the email pipeline uses it to avoid duplicates.

- [ ] **Step 1: Failing tests** for `findWorkContactMatch`: email match wins over a different name; `"  Pat  Lee "` matches `"pat lee"` when no email; returns null for no match; and a test that every `WORK_CONTACT_ROLES` id is one of the SQL check values in migration 00195 (read the file text).
- [ ] **Step 2: Run**: FAIL. **Step 3: Implement.** **Step 4: Run**: PASS.
- [ ] **Step 5:** Page: search box, role filter, list (name, role, company, number of deals); a profile dialog with editable fields and the deals list linking to each deal's documents sheet; "Add person". On the deal sheet: list parties with role, "Add person" (search existing or create). Work contacts never appear in CRM lists, Flight Control, check-ins or client counts (they live in their own table, so verify by grep that no CRM query reads `work_contacts`).
- [ ] **Step 6:** Browser check with the throwaway `/demo` data as in Task 6; delete it before committing.
- [ ] **Step 7:** Commit `feat(people): people I work with, linked to deals`.

### Task 8: Ship and hand to Andrew

- [ ] **Step 1:** From the worktree: `pnpm --filter web exec tsc --noEmit`, `pnpm turbo test` (if "timed out in 5000ms" appears, re-run with `--concurrency=1 --continue`), `pnpm --filter web build`. All pass.
- [ ] **Step 2:** Push `feat/email-assistant-part1`; `gh pr create` titled "Email assistant part 1: Outlook permissions, phone alerts, deal documents, people I work with" with a plain-language body; wait for checks and the Vercel preview; check the signed-out pages still load on the preview; then `gh pr merge --auto --squash`.
- [ ] **Step 3:** After the production deploy, verify by shape only (no figures read) in Chrome: `/settings` shows the Outlook card; `/people` loads; a transaction row opens the documents sheet.
- [ ] **Step 4:** Andrew's two steps, sent to him in chat: (1) Settings, Outlook, "Connect" and approve Microsoft's permission screen (it will list reading mail and managing calendars); (2) press "Send a test alert to my phone" and say whether it popped up. If Microsoft refuses consent, report the AADSTS code to him rather than working around it.
- [ ] **Step 5:** Append the day's SR&ED entry to `sred-entry-YYYY-MM-DD.md` in the session folder (Andrew pastes it into his log).
