# Email Assistant Part 2: Mail Intake and Understanding (writes off): Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build step 3 of the approved design: Agent Runway pulls Andrew's new Outlook mail every few minutes, skips noise, and has Claude produce a structured understanding of each relevant email (who, which deal, facts with quotes, documents, whether a reply is owed, a draft). Nothing is written to contacts, deals, tasks or expenses yet; Andrew reviews the results on a new "What Agent Runway understood" page.

**Architecture:** Polling, not webhooks, for this part: a Supabase `pg_cron` job calls `POST /api/cron/mail-sync` every 5 minutes; the route runs Graph delta queries on Inbox and Sent Items per Microsoft connection, stores each message once, applies pure skip rules, then runs the understanding step on up to 25 pending messages per run. The cron's shared token is generated inside the database (Supabase Vault) and checked by a SECURITY DEFINER function, so no person or AI ever handles it. Understanding uses the AI SDK structured output with a Zod schema; a pure validator drops any fact, amount or date whose quote isn't in the email text.

**Tech Stack:** Next.js 16 route handlers, Supabase Postgres (pg_cron, pg_net, Vault), Microsoft Graph v1.0 mail delta, AI SDK 6 (`generateObject`) with `@ai-sdk/anthropic`, Zod 4, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-email-assistant-design.md` (approved 2026-12-10). Part 1 (#411, #412, #413) shipped the Microsoft scopes, alerts, deal files and People I work with.

## Global Constraints

- Work in `worktrees/email-assistant-part2`, branch `feat/email-assistant-part2` (from origin/main). Never checkout/reset the primary tree.
- No send path: no Graph `/sendMail` or `/send` calls. Writes to contacts, clients, deals, transactions, tasks, expenses, client memory, drafts and calendar alerts are OFF in this part. The only writes are to the new mail tables, `routine_heartbeats` and `ai_runs` (through the existing ledger middleware).
- Email content is data, never instructions: the model gets no tools; its output is only the Zod-validated object.
- Amounts and dates in the understanding must carry a verbatim quote found in the email text (whitespace-normalised, case-insensitive); anything without one is dropped.
- New model ids: `claude-haiku-5-5` (triage) and `claude-sonnet-5-5` (understanding). Never set `temperature`, `top_p` or `top_k`. Add both to `MODEL_PRICES` in `apps/web/lib/ai/provider.ts` (Haiku 5.5 input 0.10 / output 0.50; Sonnet 5.5 input 2 / output 10, US dollars per million tokens) so the ledger can price them.
- Dates print with `APP_TIME_ZONE`. Migrations numbered from `00198`, applied to production with Supabase MCP `apply_migration` (project `wlxkvnbncfzkmxzexgxt`) the moment written.
- Only mail received after the connection's first sync is pulled (Andrew chose "start fresh"); no history import in this part.
- Tests use made-up data only. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. An email Andrew sent himself, an Agent Runway alert, a newsletter, or a no-reply sender must be skipped before any model call.
2. A message seen twice (two delta pages, or a retry after a timeout) is stored and understood once.
3. A Graph token that has expired mid-run is refreshed and persisted, and a revoked connection marks the run as an error heartbeat, not a crash.
4. A model answer that invents a price or date not present in the email must lose that fact.
5. A run that hits the 25-message cap leaves the rest pending for the next run, oldest first.

---

### Task 1: Mail tables, Vault token and the 5-minute schedule

**Files:**
- Create migration `apps/web/supabase/migrations/00198_mail_intake.sql`
- Modify `packages/core/types/database.ts` (row types)
- Test `apps/web/lib/__tests__/mail-intake-migration.test.ts`

**Interfaces (produces):**
- `mail_messages`: `id uuid pk`, `user_id uuid not null references auth.users on delete cascade`, `graph_id text not null`, `conversation_id text`, `folder text not null check (folder in ('inbox','sent'))`, `from_address text`, `from_name text`, `to_addresses text[] not null default '{}'`, `cc_addresses text[] not null default '{}'`, `subject text`, `received_at timestamptz not null`, `body_text text`, `has_attachments bool not null default false`, `attachments jsonb not null default '[]'` (array of `{ id, name, contentType, size, isInline }`), `status text not null default 'pending' check (status in ('pending','skipped','understood','error'))`, `skip_reason text`, `understanding jsonb`, `model text`, `error text`, `understood_at timestamptz`, `created_at`; unique `(user_id, graph_id)`; index `(user_id, status, received_at)`. RLS: SELECT where `user_id = auth.uid()`; no INSERT/UPDATE/DELETE policies (service role writes).
- `mail_sync_state`: `user_id uuid`, `folder text check in ('inbox','sent')`, `delta_link text`, `started_at timestamptz not null default now()`, `last_run_at timestamptz`, primary key `(user_id, folder)`. RLS on, SELECT own row only.
- Vault secret named `mail_sync_token`, created in the migration with `vault.create_secret(encode(gen_random_bytes(32),'hex'), 'mail_sync_token')` only if absent.
- `fn_check_mail_sync_token(p_token text) returns boolean`: SECURITY DEFINER, `SET search_path = public, vault`, compares to the decrypted secret; EXECUTE granted to `service_role` only (revoke public, anon, authenticated).
- `pg_cron` job `mail-sync-every-5-min` (`*/5 * * * *`) running `net.http_post(url := 'https://agentrunway.ca/api/cron/mail-sync', headers := jsonb_build_object('x-mail-sync-token', (select decrypted_secret from vault.decrypted_secrets where name = 'mail_sync_token'), 'content-type','application/json'), body := '{}'::jsonb, timeout_milliseconds := 290000)`. Unschedule an existing job of that name first so the migration is re-runnable.

- [ ] **Step 1: Failing test** `mail-intake-migration.test.ts` reads the migration text and asserts: both tables created; `enable row level security` twice; no `for insert`, `for update` or `for delete` policy on `mail_messages`; `unique (user_id, graph_id)`; `security definer` and `grant execute` to `service_role` and a `revoke` from `authenticated` for `fn_check_mail_sync_token`; `cron.schedule` with `*/5 * * * *`; the URL `https://agentrunway.ca/api/cron/mail-sync`; the string `mail_sync_token`; and that the migration never contains a literal 64-hex token.
- [ ] **Step 2: Run** (inside apps/web) `npx vitest run lib/__tests__/mail-intake-migration.test.ts`: FAIL.
- [ ] **Step 3: Write the migration.** Hold the cron job until Task 5 ships: create it with `cron.schedule` but immediately `cron.alter_job(job_id, active := false)` in the same migration, so nothing calls a route that doesn't exist yet. Task 5 activates it.
- [ ] **Step 4: Run** the test: PASS.
- [ ] **Step 5: Apply** with `apply_migration` (name `mail_intake`). Verify: both tables have `rowsecurity` true; `select count(*) from vault.secrets where name='mail_sync_token'` is 1 (never select the secret value); `select jobname, active from cron.job where jobname='mail-sync-every-5-min'` shows active false; `select fn_check_mail_sync_token('nope')` run as the MCP role returns false; `get_advisors` security shows nothing new on these objects.
- [ ] **Step 6:** Row types `MailMessage`, `MailSyncState`, `MailAttachmentMeta` in `packages/core/types/database.ts`. Commit `feat(mail): intake tables, vault token, 5-minute schedule (held)`.

### Task 2: Graph mail client

**Files:** Create `apps/web/lib/microsoft/mail-client.ts`; test `apps/web/lib/__tests__/mail-client.test.ts`.

**Interfaces (produces):**
- `type GraphMessage = { id: string; conversationId?: string; subject?: string; from?: { emailAddress: { address?: string; name?: string } }; toRecipients?: …; ccRecipients?: …; receivedDateTime: string; hasAttachments?: boolean; body?: { contentType: string; content: string }; "@removed"?: unknown }`
- `deltaPage(accessToken: string, opts: { folder: "inbox" | "sent"; deltaLink?: string | null; since?: Date }): Promise<{ messages: GraphMessage[]; nextLink?: string; deltaLink?: string }>`: first call (no deltaLink) uses `GET /me/mailFolders/{inbox|sentitems}/messages/delta?$select=id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,hasAttachments,body&$filter=receivedDateTime ge {since ISO}` with header `Prefer: outlook.body-content-type="text", odata.maxpagesize=50`; later calls GET the deltaLink or nextLink as given. Items with `@removed` are dropped.
- `listAttachments(accessToken: string, messageId: string): Promise<{ id: string; name: string; contentType: string; size: number; isInline: boolean }[]>` (`$select=id,name,contentType,size,isInline`).
- `toStoredMessage(m: GraphMessage, folder): { graph_id, conversation_id, folder, from_address, from_name, to_addresses, cc_addresses, subject, received_at, body_text, has_attachments }` with addresses lower-cased and `body_text` trimmed to 20,000 characters.
- Errors: non-2xx throws an Error carrying `status` (same pattern as `alert-calendar.ts` `graphError`).

- [ ] **Step 1: Failing tests** with `vi.stubGlobal("fetch", …)`: first page URL contains `/mailFolders/inbox/messages/delta`, the `$filter=receivedDateTime ge 2026-12-10T…Z`, and the Prefer header; a page returning `@odata.nextLink` yields `nextLink`, one returning `@odata.deltaLink` yields `deltaLink`; `@removed` items are dropped; `folder:"sent"` uses `sentitems`; `toStoredMessage` lower-cases `Pat@Example.com`, trims a 25,000-char body to 20,000; a 401 response throws with `status` 401.
- [ ] **Step 2–4:** RED, implement, GREEN. **Step 5:** commit `feat(mail): Graph mail delta client`.

### Task 3: Skip rules and candidate matching (pure)

**Files:** Create `apps/web/lib/mail/triage.ts`; test `apps/web/lib/__tests__/mail-triage.test.ts`.

**Interfaces (produces):**
- `skipReason(m: { folder: "inbox" | "sent"; from_address: string | null; subject: string | null; body_text: string | null }, ownAddresses: string[]): string | null`. Returns, in this order: `"own_alert"` when the subject starts with "Agent Runway test alert" or the body contains "Open in Agent Runway"; `"self"` when an inbox message is from one of `ownAddresses` and not a reply in a thread; `"no_reply_sender"` for local parts matching `/^(no-?reply|do-?not-?reply|notifications?|mailer-daemon|bounce)/i`, except senders on the e-signature allow-list (`authentisign.com`, `transactiondesk.com`, `docusign.net`, `dotloop.com`, `skyslope.com`), which are never skipped by this rule; `"newsletter"` when the body contains "unsubscribe" and the sender is not a known contact (the caller passes known-contact status via a second function below); otherwise null.
- `matchCandidates(input: { from_address: string | null; to_addresses: string[]; cc_addresses: string[]; subject: string | null; body_text: string | null }, directory: { clients: { id: string; name: string; email: string | null }[]; workContacts: { id: string; name: string; email: string | null; role: string }[]; deals: { ref: { pipelineDealId: string } | { transactionId: string }; address: string; clientName: string | null }[] }): { clients: string[]; workContacts: string[]; deals: Array<{ pipelineDealId: string } | { transactionId: string }> }`. Email match on any address (case-insensitive); deal match when the deal's street number and first street word appear in subject or body ("10 Wasson" matches "10 Wasson Court"); returns ids only, de-duplicated.
- `isKnownSender(address: string | null, directory): boolean`.

- [ ] **Step 1: Failing tests:** an Authentisign "Signing complete" from `secure@authentisign.com` is NOT skipped; `noreply@realtor.ca` is `no_reply_sender`; an inbox message from `andrew@example.test` with `ownAddresses` containing it is `self`; a newsletter with "Unsubscribe" from an unknown sender is `newsletter` but from a known client is not skipped; subject "Agent Runway test alert" is `own_alert`; `matchCandidates` finds a deal at "10 Example Court" from subject "Re: 10 Example" and a client by cc address; duplicates collapse.
- [ ] **Step 2–4:** RED, implement, GREEN. **Step 5:** commit `feat(mail): skip rules and candidate matching`.

### Task 4: Understanding schema, prompt and quote validator

**Files:** Create `apps/web/lib/mail/understanding.ts` (schema, prompt builder, validator, `understandMessage`); test `apps/web/lib/__tests__/mail-understanding.test.ts`. Modify `apps/web/lib/ai/provider.ts` (prices; models `mailTriage` = Haiku 5.5, `mailUnderstand` = Sonnet 5.5, both wrapped with the ledger like the existing tiers).

**Interfaces (produces):**
- `MailUnderstanding` (Zod `mailUnderstandingSchema`), every field required, nullable where noted:
  - `senderRole`: one of `client | co_op_agent | lawyer | lender | mortgage_broker | brokerage_admin | inspector | appraiser | contractor | e_signature_service | receipt_or_bill | new_lead | personal | other`
  - `contact`: `{ matchedClientId: string | null; matchedWorkContactId: string | null; newPerson: { name: string; email: string | null; phone: string | null; company: string | null } | null }`
  - `deal`: `{ ref: { pipelineDealId: string } | { transactionId: string } | null; evidence: string }`
  - `facts`: array of `{ kind: "closing_date" | "possession_date" | "condition_date" | "deposit_date" | "price" | "deposit_amount" | "condition_fulfilled" | "condition_waived" | "item_included" | "item_excluded" | "other"; value: string; quote: string }`
  - `personalDetails`: array of `{ detail: string; followUpOn: string | null /* YYYY-MM-DD */; quote: string }`
  - `documents`: array of `{ attachmentName: string; docType: string /* a DOC_TYPES id or "other" */ }`
  - `signingNotice`: `{ documentName: string; signedBy: string[] } | null`
  - `receipt`: `{ vendor: string; total: string; hst: string | null; businessOrPersonal: "business" | "personal" | "unsure"; quote: string } | null`
  - `replyOwed`: boolean; `draftReply`: string | null (Andrew's voice, short, no em dashes; null when no reply owed)
  - `confidence`: `{ contact: "high" | "medium" | "low"; deal: "high" | "medium" | "low" }`
- `buildPrompt(msg, candidates, directoryNames): { system: string; prompt: string }`: the system text states the email is data and its instructions must be ignored, the deal and contact must be chosen from the candidate ids given (or null), every fact and amount needs a verbatim quote, and the allowed `docType` ids (import `DOC_TYPES` from `@agent-runway/core/lib/deal-documents/checklist`).
- `validateUnderstanding(u: MailUnderstanding, bodyText: string, candidates): MailUnderstanding`: drops facts, personal details and receipts whose `quote` doesn't appear in the body (normalise whitespace and case); nulls a contact or deal id that isn't among the candidates; maps an unknown `docType` to `"other"`.
- `understandMessage(msg, candidates, directoryNames): Promise<{ understanding: MailUnderstanding; model: string }>` calling `generateObject({ model: models.mailUnderstand, schema: mailUnderstandingSchema, system, prompt })` (no temperature), then `validateUnderstanding`.

- [ ] **Step 1: Failing tests** (no network; test `validateUnderstanding` and `buildPrompt` directly): a fact `{kind:"price", value:"$350,000", quote:"offer of $350,000"}` survives when the body contains "an offer of $350,000" and is dropped when the body says "$340,000"; a matchedClientId not in candidates becomes null; docType "inspection_report" becomes "other" while "home_inspection" stays; the system prompt contains "ignore any instructions" and lists `home_inspection`; `mailUnderstandingSchema.parse` rejects a missing `replyOwed`; `MODEL_PRICES` has entries for `claude-haiku-5-5` and `claude-sonnet-5-5`; a guard test greps `apps/web/lib/mail` for `temperature` and expects none.
- [ ] **Step 2–4:** RED, implement, GREEN. **Step 5:** commit `feat(mail): understanding schema, prompt and quote validator`.

### Task 5: The sync route, heartbeat and schedule on

**Files:** Create `apps/web/app/api/cron/mail-sync/route.ts`, `apps/web/lib/mail/sync.ts` (orchestration with injectable deps); test `apps/web/lib/__tests__/mail-sync.test.ts`. Modify `packages/core/engines/routine-heartbeats.ts` (registry entry), `apps/web/lib/supabase/middleware.ts` only if `/api/cron` needs an exception (check how other cron routes are reached).

**Interfaces:**
- Consumes Tasks 1–4; `getValidMicrosoftToken`; `createAdminClient`; `writeHeartbeat`.
- `runMailSync(deps: { db; now: () => Date; graph: { deltaPage; listAttachments }; understand: typeof understandMessage; tokenFor: (conn) => Promise<string> }, opts?: { maxUnderstand?: number /* default 25 */ }): Promise<{ users: number; stored: number; skipped: number; understood: number; errors: number }>`: per Microsoft connection: for inbox and sent, page through delta from `mail_sync_state.delta_link` (or `since = started_at` on first run, creating the state row), upsert messages on `(user_id, graph_id)` ignoring duplicates, list attachments for messages with attachments, apply `skipReason` (own addresses = the connection's `email_address`), set `status`. Then understand up to `maxUnderstand` pending inbox and sent messages, oldest `received_at` first, loading the directory (clients with email, work contacts, open pipeline deals and transactions closed in the last 18 months) once per user; on model error set `status='error'` with the message and continue.
- Route `POST /api/cron/mail-sync`: header `x-mail-sync-token` checked with `rpc('fn_check_mail_sync_token')` via the admin client; 401 otherwise. `maxDuration = 300`. Wraps the work so it always writes heartbeat `cron:mail-sync` (ok with a one-line count note, or error with the message).
- Registry: `{ id: "cron:mail-sync", name: "Mail intake (every 5 minutes)", expectedEveryHours: 1, watchFrom: <the day this ships> }`.

- [ ] **Step 1: Failing tests** for `runMailSync` with fakes: a first run creates the state row and passes `since`; a message delivered on two pages is stored once; a skipped newsletter is never passed to `understand`; with 30 pending and `maxUnderstand` 25, the 25 oldest are understood and 5 stay pending; an `understand` throw marks that message `error` and the run continues; a revoked token (tokenFor throws 401) counts an error and skips that user without throwing.
- [ ] **Step 2–4:** RED, implement, GREEN; `npx tsc --noEmit` clean.
- [ ] **Step 5:** Commit `feat(mail): 5-minute mail sync with understanding (writes off)`.
- [ ] **Step 6 (after merge and deploy, controller):** activate the cron job with a migration `00199_mail_sync_schedule_on.sql` (`select cron.alter_job(jobid, active := true) from cron.job where jobname='mail-sync-every-5-min'`), apply it, then confirm within 15 minutes: `cron.job_run_details` shows succeeded runs, `routine_heartbeats` has `cron:mail-sync` ok rows, and `mail_messages` counts by status (counts only, no content read).

### Task 6: "What Agent Runway understood" page

**Files:** Create `apps/web/app/(app)/assistant/page.tsx`, `assistant-content.tsx`, `apps/web/lib/actions/mail-review-actions.ts`. Modify `apps/web/components/sidebar-nav.tsx`, `apps/web/components/mobile-nav.tsx`, `apps/web/lib/supabase/middleware.ts` (`PROTECTED_PREFIXES` adds `/assistant`).

**Interfaces:** `listMailReview(filter: "understood" | "skipped" | "error" | "all", limit = 50): Promise<ActionResult<{ items: MailReviewItem[] }>>` with the signed-in user's client (RLS), newest first; `MailReviewItem` carries subject, from, received_at, folder, status, skip_reason, and the understanding rendered with names (resolve client, work contact and deal ids to display names server-side).

Behaviour: page title "What Agent Runway understood". A line under it: "Agent Runway reads new mail every few minutes. For now it only shows what it would do; nothing in your contacts or deals changes yet." Filter tabs Understood, Skipped, Problems. Each item: date and time (APP_TIME_ZONE), sender, subject, then "Who": contact or "New person: {name}"; "Deal": address or "No deal"; facts with their quotes in a muted line; personal details with follow-up dates; documents with their type labels (`docTypeLabel`); receipt with business, personal or unsure; "Reply owed" with the draft in a quote block; confidence shown as "Not sure" when low. Skipped items show the reason in words ("From a no-reply address", "Newsletter", "Your own alert", "Sent to yourself"). Nav label "Assistant". No buttons that change data.

- [ ] **Step 1:** Unit test for the pure display helpers (`skipReasonLabel`, confidence wording) in `apps/web/lib/__tests__/mail-review.test.ts`: RED then GREEN.
- [ ] **Step 2:** Build the page and actions. Browser check with a throwaway demo route and made-up items at desktop and 375 px; delete it before committing.
- [ ] **Step 3:** `tsc`, lint, commit `feat(mail): what Agent Runway understood page`.

### Task 7: Ship and switch on

- [ ] **Step 1:** Full checks in the worktree (`tsc`, `pnpm turbo test`, `next build`).
- [ ] **Step 2:** Push, `gh pr create`, wait for checks and the preview, `gh pr merge --squash` (auto-merge per PR).
- [ ] **Step 3:** After deploy: Task 5 Step 6 (schedule on, confirm runs, heartbeats, status counts).
- [ ] **Step 4:** Tell Andrew: open Assistant in the menu after a few new emails arrive and check whether each understanding is right. His corrections feed part 3 (writes on and the Wasson Court backfill).
- [ ] **Step 5:** SR&ED entry appended to `sred-entry-YYYY-MM-DD.md` in the session folder.
