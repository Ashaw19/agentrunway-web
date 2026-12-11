# Email Assistant Part 5, Piece 2: Drafts and Alerts: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a new email needs Andrew's reply, a reply draft waits in his Outlook Drafts and his phone gets an alert; an email still unanswered after 2 business days alerts once more; alerts disappear when he replies; new discrepancy flags and "Business or personal?" receipts alert too.

**Architecture:** A pure rules module decides what is due (draft, reply alert, unanswered alert, flag or receipt alert, clear) and when it pops (quiet hours). A runner, called by the 5-minute mail cron after acting on mail, carries those decisions out with Graph (`createReply` draft, `createAlert`, `deleteAlert`) and records each alert in a new `assistant_alerts` table, one row per thing alerted, so nothing alerts twice. Nothing is ever sent.

**Tech Stack:** Next.js 16 route handlers, Supabase Postgres, Microsoft Graph v1.0, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-email-assistant-part5-act-on-mail-design.md`, section "Drafts and alerts (build step 6)" (approved by Andrew 2026-12-10; "Build it", then "Go ahead" for piece 2). Parent: `docs/superpowers/specs/2026-12-10-email-assistant-design.md` sections 6 and 7.

## Global Constraints

- Worktree `worktrees/assistant-part5b`, branch `feat/assistant-part5-drafts-alerts`. Never checkout or reset the primary tree.
- Never send: no Graph `/send`, `/sendMail`, `/reply`, `/replyAll` or `/forward`. Drafts only, through `POST /me/messages/{id}/createReply` (saved to Drafts by Graph).
- A draft and a reply alert only for inbox mail that was acted on by piece 1 (`applied_at` set, `received_at >= mail_sync_state.started_at`), with `understanding.replyOwed` true, a non-empty `draftReply`, and sender role one of `client`, `new_lead`, `co_op_agent`, `lawyer`, `lender`, `mortgage_broker`, `brokerage_admin`, `inspector`, `appraiser`, `contractor`, `other`. Never `personal`, `receipt_or_bill`, `e_signature_service`.
- No draft or alert when Andrew already replied: a `sent` message in `mail_messages` with the same `conversation_id` and `received_at` after the inbox message's `received_at`.
- One email never gets two drafts: the draft id is stored before anything else; when a draft request may have died mid-call (`draft_state = 'requesting'`), look in Drafts for a message in that conversation before creating another.
- Alert time: now + 5 minutes, or 07:30 Atlantic the next morning when now is between 21:00 and 07:00 Atlantic (07:30 the same morning when before 07:00). Daylight saving aware (use the `atlanticWallClock` pattern in `lib/deals/condition-alerts.ts`).
- Unanswered: 2 business days after `received_at` (Atlantic; Saturday and Sunday skipped; holidays not skipped), still no reply → one more alert, titled `Still waiting on a reply: <name>`. Once per email. Mail older than 14 days is never alerted.
- Reply alert title: `Reply drafted for <name>`; `<name>` is the sender's display name, else the address's local part. Event body: the subject, the draft text, "Open the draft in Outlook" (`webLink` from Graph), and "Open in Agent Runway" (`https://agentrunway.ca/assistant`).
- Flag alerts: each new open `assistant_flags` row of kind `discrepancy` or `condition_email` created after this ships alerts once, title = the flag title. Receipt alerts: each `mail_receipts` row with `decision = 'ask'` created after this ships alerts once, title `Business or personal? <vendor> $<total>`. Both link to `https://agentrunway.ca/assistant`.
- Clearing: when Andrew's reply appears, delete that email's open reply and unanswered alert events (`deleteAlert`, 404 is fine) and mark them cleared. The draft is left alone.
- At most 30 alerts created per user per Atlantic day; past that, the rest wait for tomorrow.
- No email content in logs or stored errors (ids and status codes only). No em or en dashes in alert text Agent Runway writes.
- Migration `00208`, applied with Supabase MCP `apply_migration` (project `wlxkvnbncfzkmxzexgxt`) once its test passes. No DELETE, no DROP TABLE, no UPDATE without WHERE.
- Tests use made-up data. Inside `apps/web`: `npx vitest run <path>`; `--concurrency=1` on timeouts. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A run that dies between Graph creating the draft and the database storing its id must not leave two drafts after the next run. Test in Task 4.
2. Andrew replies from his phone a minute after the email arrives: no draft, no alert, or the alert is removed on the next run. Test in Task 4.
3. An email that arrives Friday evening is "unanswered" on Tuesday morning, not Sunday. Test in Task 2.
4. Old mail, backfill mail, personal mail and receipts never get drafts. Test in Task 4.
5. Outlook refusing (401/429/500) leaves the row retryable and never stores a half-created alert as sent. Test in Task 4.

---

### Task 1: Migration 00208 and types

**Files:** Create `apps/web/supabase/migrations/00208_drafts_and_alerts.sql`; modify `packages/core/types/database.ts`; test `apps/web/lib/__tests__/drafts-alerts-migration.test.ts`.

**Produces:**
- `mail_messages` gains `draft_state text not null default 'none' check (draft_state in ('none','requesting','created','failed','skipped'))`, `draft_graph_id text`, `draft_web_link text`, `draft_attempts int not null default 0`, `replied_at timestamptz`.
- `assistant_alerts`: `id uuid pk default gen_random_uuid()`, `user_id uuid not null references auth.users on delete cascade`, `kind text not null check (kind in ('reply','unanswered','flag','receipt_question'))`, `source_id uuid not null` (mail_messages.id for reply/unanswered, assistant_flags.id, mail_receipts.id), `event_id text`, `alert_at timestamptz not null`, `status text not null default 'pending' check (status in ('pending','sent','failed','cleared'))`, `attempts int not null default 0`, `created_at`, `updated_at`; unique `(user_id, kind, source_id)`; index `(user_id, status)`; RLS on, SELECT own only; service role SELECT/INSERT/UPDATE.
- `alerts_since timestamptz` is not needed: "created after this ships" is the migration time, stored as a row in a tiny table is overkill; instead the runner only considers flags and receipts with `created_at >= '<migration timestamp>'` taken from a constant `ALERTS_START` in code set to the merge day `2026-12-11T00:00:00Z`.
- Types `AssistantAlert`, `DraftState`; `MailMessage` gains the five fields.

- [ ] **Step 1: Failing test** asserts the columns, checks, unique key, RLS on, no insert/update/delete policy for authenticated, no `DELETE FROM`, no `DROP TABLE`.
- [ ] **Steps 2–4:** RED, write, GREEN. **Step 5:** controller applies (`drafts_and_alerts`) and verifies RLS and advisors. **Step 6:** commit `feat(mail): 00208 drafts and alerts`.

### Task 2: Pure rules

**Files:** Create `apps/web/lib/mail/reply-rules.ts`; test `apps/web/lib/__tests__/mail-reply-rules.test.ts`.

**Produces:**

```ts
export const DRAFT_ROLES: ReadonlySet<MailUnderstanding["senderRole"]>;
export function needsDraft(m: { folder: string; applied_at: string | null; draft_state: DraftState; understanding: MailUnderstanding | null }): boolean;
export function alertAt(now: Date): Date;                 // quiet hours rule
export function addBusinessDays(iso: string, n: number): Date; // from an instant, Atlantic, weekends skipped, same wall-clock time
export function unansweredDue(receivedAt: string, now: Date): boolean; // >= 2 business days and < 14 days old
export function displayName(fromName: string | null, fromAddress: string | null): string;
export function replyAlertTitle(name: string): string;     // "Reply drafted for <name>"
export function unansweredTitle(name: string): string;     // "Still waiting on a reply: <name>"
export function receiptQuestionTitle(vendor: string, total: number): string; // "Business or personal? <vendor> $<total, 2 decimals>"
```

- [ ] **Step 1: Failing tests:** `needsDraft` false for personal, receipt_or_bill, e_signature_service, sent folder, unapplied, `draft_state` not `none`, empty draft; true for a client inbox email. `alertAt` at 14:00 Atlantic → 14:05; at 22:30 → next day 07:30 Atlantic; at 05:00 → same day 07:30; across the November daylight-saving change. `unansweredDue`: received Friday 18:00 → false Sunday, false Monday 17:00, true Tuesday 18:00; received 15 days ago → false. `displayName("", "pat@example.test") === "pat"`. Titles exact.
- [ ] **Steps 2–4:** RED, implement, GREEN. **Step 5:** commit `feat(mail): reply rules (drafts, quiet hours, business days)`.

### Task 3: Graph draft client

**Files:** Modify `apps/web/lib/microsoft/mail-client.ts`; test `apps/web/lib/__tests__/mail-client.test.ts` (extend).

**Produces:**
- `createReplyDraft(accessToken, messageId, text): Promise<{ id: string; webLink: string | null }>`: `POST /me/messages/{id}/createReply` with body `{ comment: text }`; 15 s timeout; non-2xx throws an Error with `status` and without the response body text.
- `findDraftInConversation(accessToken, conversationId): Promise<{ id: string; webLink: string | null } | null>`: `GET /me/mailFolders/drafts/messages?$filter=conversationId eq '<id>'&$select=id,webLink&$top=1` (single quotes in the id doubled).

- [ ] **Step 1: Failing tests** with a stubbed `fetch`: URL and method, `comment` body, no call to any `/send` path, timeout signal present, 403 throws with `status` 403, filter escaping, empty list → null.
- [ ] **Steps 2–4:** RED, implement, GREEN. **Step 5:** commit `feat(outlook): reply drafts (never sent)`.

### Task 4: The runner

**Files:** Create `apps/web/lib/mail/drafts-alerts.ts`; test `apps/web/lib/__tests__/mail-drafts-alerts.test.ts`.

**Consumes:** Tasks 1–3; `createAlert`, `deleteAlert` (`lib/microsoft/alert-calendar.ts`); `normaliseUnderstanding` (`lib/mail/review-display.ts`).

**Produces:**

```ts
export interface DraftsAlertsDeps {
  admin: SupabaseClient;
  now: () => Date;
  tokenForUser: (userId: string) => Promise<string | null>;
  graph: { createReplyDraft; findDraftInConversation; createAlert; deleteAlert };
}
export interface DraftsAlertsResult { drafts: number; alerts: number; cleared: number; errors: number }
export async function runDraftsAndAlerts(deps: DraftsAlertsDeps, opts: { deadlineMs?: number }): Promise<DraftsAlertsResult>;
```

Order per user with an Outlook connection (skip silently without one), stopping at the deadline:
1. **Replied:** inbox rows with `replied_at` null and a later `sent` row in the same conversation → set `replied_at`; delete their `reply`/`unanswered` alert events with status `sent` and mark them `cleared`; a `pending` one becomes `cleared` without a Graph call.
2. **Drafts:** rows where `needsDraft` and `replied_at` null, oldest first, at most 10 per run: set `draft_state='requesting'`, `draft_attempts+1` (conditional on the old state, so two runs can't both draft); if a previous attempt was `requesting`, `findDraftInConversation` first; else `createReplyDraft`; store id and link, `draft_state='created'`. A Graph error sets `failed` after 3 attempts, else back to `none`. Then insert an `assistant_alerts` row (`reply`, `alert_at = alertAt(now)`) and create the event.
3. **Unanswered:** inbox rows with a draft-worthy understanding, `replied_at` null, `unansweredDue`, no `unanswered` alert yet → make the draft if missing (step 2's path), then an `unanswered` alert.
4. **Flags and receipt questions:** open `discrepancy`/`condition_email` flags and `ask` receipts created at or after `ALERTS_START` with no alert row → alert.
5. Alert creation: insert the row first (`pending`, unique key stops duplicates), create the event, store `event_id` and `sent`; on a Graph error keep `pending`, `attempts+1`, `failed` after 3. Respect the 30-per-day cap (count `assistant_alerts` with `status='sent'` since the Atlantic day start).

- [ ] **Step 1: Failing tests** (fakes): Review Focus 1 (state `requesting` + an existing draft found → no second create); 2 (sent reply already there → no draft, no alert; reply arriving after the alert → event deleted, row cleared); 4 (backfill row, old row, personal, receipt → nothing); 5 (createAlert 500 → row pending, attempts 1, retried next run, failed after 3; createReplyDraft 401 → draft_state back to none); quiet hours used for `alert_at`; cap 30 respected; a flag created before `ALERTS_START` never alerts; no fetch to a `/send` URL anywhere (assert on the fake graph).
- [ ] **Steps 2–4:** RED, implement, GREEN. **Step 5:** commit `feat(mail): drafts and alerts runner`.

### Task 5: Wire into the cron and the Assistant page

**Files:** Modify `apps/web/app/api/cron/mail-sync/route.ts`, `apps/web/app/(app)/assistant/assistant-content.tsx` and its loader; tests extend the route/sync tests where they exist.

- Route: after condition alerts, `runDraftsAndAlerts({ admin, now, tokenForUser, graph: {...} }, { deadlineMs })` in its own try; heartbeat note adds `, N drafts, N alerts` (`, N cleared` when > 0); a failure adds `, drafts and alerts failed` without changing the outcome. Header comment updated (drafts saved, never sent).
- Assistant page: an email with `draft_state='created'` shows "Reply drafted" linking to `draft_web_link`; `replied_at` set shows "Replied".

- [ ] **Step 1: Failing tests** for the heartbeat note and the page data (draft link, replied).
- [ ] **Steps 2–4:** RED, implement, GREEN; then `npx vitest run` (whole web suite) and `npx tsc --noEmit -p .`. **Step 5:** commit `feat(mail): drafts and alerts in the 5-minute run`.
