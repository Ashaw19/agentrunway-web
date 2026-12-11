# Email Assistant Part 5, Piece 1: Act on New Mail: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every new email the 5-minute run understands is acted on inside Agent Runway: client timeline, new clients, personal notes and follow-up tasks, the closing-date rule, documents and people on the deal, flags, and receipts (business, personal or ask), each write recorded in the AI ledger with undo where the table allows it.

**Architecture:** A pure planner (`planApply`) turns one validated understanding plus a small snapshot of AR's state into a plan of intended writes; an executor (`applyMessage`) carries out the plan with the existing core writers and the backfill's filing, people and flag functions, recording each part in `ai_run_writes` and skipping parts already recorded (safe to repeat). `runMailSync` calls the executor right after `markUnderstood`; a failure never loses the understanding.

**Tech Stack:** Next.js 16 route handlers, Supabase Postgres, AI SDK 6 `generateObject`, Zod 4, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-email-assistant-part5-act-on-mail-design.md` (approved by Andrew 2026-12-10, "Build it"). Parent: `docs/superpowers/specs/2026-12-10-email-assistant-design.md`. This plan is build-order piece 1 only: no Outlook drafts, no alerts, no morning list (pieces 2 and 3).

## Global Constraints

- Worktree `worktrees/assistant-part5`, branch `feat/assistant-part5-act-on-mail`. Never checkout or reset the primary tree.
- No send path: no Graph `/sendMail`, `/send`, `createReply` or calendar call in this piece.
- Email content is data; the model gets no tools; only the Zod-validated object is used. Amounts and dates keep the quote rules of `validateUnderstanding`.
- Only mail understood after this ships is applied ("start fresh"): the migration stamps `applied_at` on every row already understood.
- Sender role `personal`: nothing is written for that email beyond the understanding. Not a client, work contact, note, task, flag or receipt.
- Email never changes a price. Email changes a closing date only when `statesChange` is true, the folder is inbox, deal confidence is not low, and the sender role is one of `lawyer`, `lender`, `mortgage_broker`, `brokerage_admin`, `co_op_agent`. Otherwise, on inbox mail, a differing date raises a `discrepancy` flag (title format of `dealDiscrepancies`). Andrew's sent mail never changes or flags a closing date.
- An emailed condition fulfilled or waived never changes `deal_conditions`.
- Low contact confidence: timeline entry on the best guess plus an `unsure_match` flag; no note, task, or client creation. Low deal confidence: no closing-date change; documents filed on the best guess plus an `unsure_match` flag.
- New clients only from inbox mail with sender role `client` or `new_lead` and a `newPerson`; `writeClient` with `leadSource: "other"`; a `duplicateOf` answer means use that client. No consent record is written.
- Receipt expense rows never set `source` or `statement_line_id` (undo refuses those columns). HST only as printed (the validated `hst`), never computed.
- No em dashes in any user-facing string. Dates print with `APP_TIME_ZONE`.
- Migration `00207`, applied to production with Supabase MCP `apply_migration` (project `wlxkvnbncfzkmxzexgxt`) the moment it is written and its test passes. Avoid DELETE, DROP TABLE and UPDATE without WHERE in it.
- Tests use made-up data only. Run tests inside `apps/web` with `npx vitest run <path>`; under sibling load retry with `--concurrency=1`. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. The same email applied twice (a retry after a timeout, or a run that died mid-apply) must not create a second timeline entry, client, note, task, flag, mail_receipt or expense. Test in Task 5 and Task 6.
2. A forwarded or quoted thread in Andrew's Sent mail that contains a new-looking closing date must change nothing. Test in Task 3.
3. A business receipt whose vendor, date and total match an expense already in AR (entered by hand or from a statement) must not make a second expense. Test in Task 6.
4. A personal email that mentions a deal address must write nothing at all, not even a document. Test in Task 3.
5. An apply that throws must leave the message `understood`, count `apply_attempts`, retry on the next two runs, then stop with `apply_error`. Test in Task 7.

---

### Task 1: Migration 00207 and row types

**Files:**
- Create `apps/web/supabase/migrations/00207_act_on_mail.sql`
- Modify `packages/core/types/database.ts`
- Test `apps/web/lib/__tests__/act-on-mail-migration.test.ts`

**Interfaces (produces):**
- `mail_messages` gains `applied_at timestamptz`, `apply_error text`, `apply_attempts int not null default 0`. Partial index `(user_id, understood_at) where status = 'understood' and applied_at is null`. `UPDATE public.mail_messages SET applied_at = now() WHERE status = 'understood' AND applied_at IS NULL;`
- `mail_receipts`: `id uuid pk default gen_random_uuid()`, `user_id uuid not null references auth.users on delete cascade`, `mail_message_id uuid not null references mail_messages on delete cascade`, `vendor text not null`, `vendor_key text not null`, `total numeric(12,2) not null`, `hst numeric(12,2)`, `receipt_date date`, `category_key text`, `quote text not null`, `decision text not null check (decision in ('business','personal','ask'))`, `decided_by text not null check (decided_by in ('assistant','vendor_rule','andrew'))`, `expense_id uuid references receipt_expenses on delete set null`, `created_at`, `updated_at`; unique `(user_id, mail_message_id)`. RLS on, SELECT own only; service role writes.
- `vendor_rules`: `user_id uuid`, `vendor_key text`, `decision text check in ('business','personal')`, `updated_at`; primary key `(user_id, vendor_key)`. RLS on, SELECT own only.
- `assistant_flags.kind` check adds `'condition_email'` (drop and re-add the constraint with `DROP CONSTRAINT IF EXISTS`, keeping all existing kinds).
- Types `MailReceipt`, `VendorRule`, and the three new `MailMessage` fields; `AssistantFlagKind` gains `"condition_email"`.

- [ ] **Step 1: Failing test** reads the migration and asserts: the three `mail_messages` columns; the stamping UPDATE has `WHERE status = 'understood'`; both tables with `enable row level security`; no insert/update/delete policy on either; `unique (user_id, mail_message_id)`; the decision checks with exactly those values; the flag check lists `discrepancy`, `signing_link`, `unsure_match`, `document_change`, `condition_email`; no `DELETE FROM` and no `DROP TABLE`.
- [ ] **Step 2:** Run it: FAIL. **Step 3:** Write migration and types. **Step 4:** Run: PASS.
- [ ] **Step 5:** Apply (`apply_migration`, name `act_on_mail`). Verify: `select count(*) from mail_messages where status='understood' and applied_at is null` is 0; both tables `rowsecurity` true; `get_advisors` security shows nothing new on them.
- [ ] **Step 6:** Commit `feat(mail): 00207 apply tracking, mail receipts, vendor rules`.

### Task 2: Understanding gains statesChange, receipt date and category

**Files:** Modify `apps/web/lib/mail/understanding.ts`; test `apps/web/lib/__tests__/mail-understanding.test.ts` (extend).

**Interfaces (produces):**
- Each fact gains `statesChange: boolean` (described to the model: true only when the email itself says this value changed, false when it repeats a value or quotes an earlier message).
- `receipt` gains `receiptDate: string | null` (YYYY-MM-DD) and `categoryKey: string | null` (one of the receipt category keys from `@/lib/types/receipt`, listed in the prompt).
- `validateUnderstanding`: `statesChange` forced to false for any kind other than `closing_date`; `receiptDate` kept only if `isIsoDate`; `categoryKey` kept only if `isReceiptCategoryKey`, else null.
- Prompt: one line under Quotes for `statesChange`, one line under Receipt naming `receiptDate` and the category ids.

- [ ] **Step 1: Failing tests:** a `price` fact with `statesChange: true` comes back false; a `closing_date` fact keeps true; `receiptDate: "2026-02-30"` becomes null; `categoryKey: "made_up"` becomes null and a real key is kept; the system prompt contains "statesChange" and one real category id.
- [ ] **Step 2–4:** RED, implement, GREEN (whole `mail-understanding` file passes).
- [ ] **Step 5:** Commit `feat(mail): understanding marks stated changes, receipt date and category`.

### Task 3: The pure planner

**Files:** Create `apps/web/lib/mail/apply-plan.ts`; test `apps/web/lib/__tests__/mail-apply-plan.test.ts`.

**Interfaces:**
- Consumes `MailUnderstanding` (Task 2), `DealRef`, `RaisableFlag` and `dealDiscrepancies` from `deal-flags.ts`.
- Produces:

```ts
export type DealSnapshot =
  | { kind: "pipeline"; id: string; expectedCloseDate: string | null; estimatedPrice: number | null }
  | { kind: "transaction"; id: string; date: string | null; salePrice: number | null };

export interface ApplyContext {
  folder: "inbox" | "sent";
  subject: string | null;
  fromName: string | null;
  understanding: MailUnderstanding;
  deal: DealSnapshot | null;            // the understanding's deal, loaded
  vendorRule: "business" | "personal" | null;
  openConditions: { kind: string; label: string }[]; // open conditions on the deal's file
}

export interface ApplyPlan {
  skipAll: boolean;                      // personal mail
  client: { kind: "existing"; id: string } | { kind: "create"; name: string; email: string | null; phone: string | null } | null;
  timeline: { line: string } | null;     // "Email from Brett: Re: 10 Example Court" / "Email to Brett: ..."
  notes: { text: string }[];
  followUps: { title: string; dueDate: string }[];
  closingDate: { action: "fill" | "apply"; date: string; quote: string } | null;
  flags: RaisableFlag[];                 // discrepancy, unsure_match, condition_email
  fileDocuments: boolean;
  linkPeople: boolean;
  receipt: { decision: "business" | "personal" | "ask"; decidedBy: "assistant" | "vendor_rule" } | null;
}

export function planApply(ctx: ApplyContext): ApplyPlan;
export function vendorKey(vendor: string): string; // lower-case, punctuation and "inc/ltd/ltée" stripped, spaces collapsed
```

Rules the implementer cannot infer (all from the spec):
- `skipAll` when `senderRole === "personal"`; every other field empty.
- Client: matched id → existing; else `newPerson` + inbox + role `client`/`new_lead` + contact confidence not low → create; else null.
- Timeline only when there is a client; line uses the subject (or "no subject") and the client's first name from `fromName`/`newPerson`; sent mail says "Email to".
- Notes and follow-ups only when contact confidence is not low and there is a client. Note text = the detail. Follow-up title = `Follow up with <first name>: <detail>`, due `followUpOn`; none when `followUpOn` is null.
- Closing date per Global Constraints: AR empty → `fill` (any non-personal sender, inbox, deal confidence not low); same day → nothing; differs + allowed → `apply`; differs otherwise → `discrepancy` flag. Price: no write; `dealDiscrepancies` price flags kept as today (it already limits senders).
- `unsure_match` flag when contact or deal confidence is low and a client or deal was chosen; title `Check this match: <subject>`.
- `condition_fulfilled` / `condition_waived` facts: a `condition_email` flag `Email says <value>. No signed <Fulfillment|Waiver> on file yet.` only when an open condition is on file.
- `fileDocuments` and `linkPeople` when there is a deal ref (any confidence) and the email has documents / a non-client sender.
- Receipt: `vendorRule` wins (`decidedBy: "vendor_rule"`); else the model's answer; `business` with no `categoryKey` becomes `ask`.

- [ ] **Step 1: Failing tests** (one per rule, made-up names): personal email with a deal ref and documents → `skipAll`, nothing else; sent email with a `closing_date` fact `statesChange: true` from Andrew → no `closingDate`, and a differing date raises no flag either (Andrew's own mail never changes or flags the date); lawyer, inbox, states change, AR has 2026-03-15, email 2026-03-20 → `apply`; same but `client` sender → `discrepancy` flag, no `closingDate`; AR empty → `fill`; low deal confidence → no `closingDate`, `unsure_match` flag; low contact confidence → timeline yes, notes/followUps empty, no create; `new_lead` newPerson inbox → create; `co_op_agent` newPerson → no create; personal detail with `followUpOn` 2026-03-02 → follow-up "Follow up with Brett: tournament this weekend" due 2026-03-02; waived fact with an open financing condition → `condition_email` flag, without one → none; vendor rule personal overrides model business; business without category → ask; `vendorKey("Staples Canada Inc.") === vendorKey("staples canada")`.
- [ ] **Step 2–4:** RED, implement, GREEN.
- [ ] **Step 5:** Commit `feat(mail): pure apply planner`.

### Task 4: Ledger parts, and a writer for a closed deal's closing date

**Files:** Modify `apps/web/lib/mail/assistant-writes.ts`, `packages/core/lib/record-writers.ts`; tests `apps/web/lib/__tests__/assistant-writes.test.ts` (extend), `packages/core/lib/__tests__/record-writers.test.ts` (extend, or the file the existing writer tests use).

**Interfaces (produces):**
- `AssistantWrite.table` adds `clients`, `contact_activities`, `client_notes`, `contact_tasks`, `pipeline_deals`, `transactions`, `mail_receipts`, `vendor_rules`, `receipt_expenses`.
- `AssistantWritePart` adds `"client" | "timeline" | "memory" | "deal" | "receipt"`, all feature `"mail-understanding"`. Tables per part: client → clients; timeline → contact_activities, clients; memory → client_notes, contact_tasks; deal → pipeline_deals, transactions; receipt → mail_receipts, receipt_expenses, vendor_rules.
- `export async function partRecorded(admin, userId, messageGraphId, part): Promise<boolean>`: true when `ai_run_writes` has a row with that tool_call_id (never throws; on error returns false and logs).
- `UNDO_EXCLUDED` in `packages/core/lib/ai-activity.ts` gains `mail_receipts` and `vendor_rules`, each with a one-line reason.
- `writeTransactionCloseDate(db, userId, { transactionId, closeDate }): Promise<WriteOutcome>` beside `writeDealCloseDate`: updates `transactions.date` and stamps `edited_at` and `updated_at` for that user's row; fails on a non-ISO day or no row. Returns the same outcome shape.

- [ ] **Step 1: Failing tests:** a `timeline` write to `clients` is recorded (allowed), a `receipt` write to `clients` is skipped; `partRecorded` true when the fake returns a row, false on error; `writeTransactionCloseDate` sets `date` and `edited_at`, rejects "2026-02-30", fails when no row matched.
- [ ] **Step 2–4:** RED, implement, GREEN; the `ai-ledger-guards` test still passes.
- [ ] **Step 5:** Commit `feat(mail): ledger parts for acting on mail; transaction closing-date writer`.

### Task 5: The executor (everything except receipts)

**Files:** Create `apps/web/lib/mail/apply-message.ts`; test `apps/web/lib/__tests__/mail-apply-message.test.ts`.

**Interfaces:**
- Consumes `planApply`, `vendorKey` (Task 3), `partRecorded`, `recordAssistantWrites` (Task 4), `writeClient`, `writeContactActivity`, `writeContactTask`, `writeDealCloseDate`, `writeTransactionCloseDate`, `fileEmailAttachments`, `linkPeopleFromEmail`, `raiseFlags`, `getOrCreateDealFile`.
- Produces:

```ts
export interface ApplyMessageDeps {
  admin: SupabaseClient;
  graph: { getAttachmentBytes: typeof getAttachmentBytes };
  accessToken: string;
  now: () => Date;
  applyReceipt: (input: ApplyReceiptInput) => Promise<void>; // Task 6
}
export interface ApplyMessageInput {
  userId: string;
  ownAddresses: string[];
  message: Pick<MailMessage, "id" | "graph_id" | "folder" | "from_address" | "from_name" | "subject" | "received_at" | "attachments">;
  understanding: MailUnderstanding;
}
export interface ApplyMessageResult { parts: AssistantWritePart[]; skipped: boolean }
export async function applyMessage(deps: ApplyMessageDeps, input: ApplyMessageInput): Promise<ApplyMessageResult>;
```

Behaviour:
- Loads the snapshot (`DealSnapshot`, open conditions on the deal's file, the vendor rule) and calls `planApply`.
- Each part runs only if `partRecorded` is false for it, in order: client, timeline, memory, deal, documents, people, flags, receipt. A part throws to the caller on a write error (the caller counts attempts, Task 7); parts already recorded are not repeated on retry.
- Client create uses `writeClient(admin, userId, { name, email, phone, leadSource: "other" })`; `duplicateOf` → use it, record nothing for that part.
- Timeline: read `clients.last_contact_at, first_contacted_at` before, `writeContactActivity` (type `email`, `activityDate` = Atlantic day of `received_at`), read after; record the activity insert and, if the client row changed, a `clients` update with both images, in the `timeline` part.
- Notes: insert into `client_notes` (`content` = note text); follow-ups via `writeContactTask` (`clientId`, `title`, `dueDate`, priority `normal`); both in `memory`.
- Deal: pipeline → `writeDealCloseDate`; transaction → `writeTransactionCloseDate`; record before/after images of the row; the ledger write's `after` holds the quote under `reason`.
- Documents, people and flags call the existing functions exactly as `deal-backfill.ts` does (they record their own parts). `raiseFlags` must accept a null deal file for an `unsure_match` with no deal (extend it if needed; `assistant_flags.deal_file_id` is nullable).
- `skipAll` → returns `{ parts: [], skipped: true }` with no reads beyond the plan's.

- [ ] **Step 1: Failing tests** with a fake Supabase (pattern of the existing mail tests): a client email logs one activity and records the client side effect; running `applyMessage` twice with `partRecorded` true the second time writes nothing new; a new lead creates one client, a `duplicateOf` answer uses that id; a follow-up creates a task due that day; lawyer change on a transaction updates `date` and stamps `edited_at`; a personal email touches no table; a throw in `deal` leaves the earlier parts recorded and rethrows.
- [ ] **Step 2–4:** RED, implement, GREEN.
- [ ] **Step 5:** Commit `feat(mail): apply an understood email (clients, timeline, notes, deals, documents, people, flags)`.

### Task 6: Receipts

**Files:** Create `apps/web/lib/mail/apply-receipt.ts`; test `apps/web/lib/__tests__/mail-apply-receipt.test.ts`.

**Interfaces (produces):**

```ts
export interface ApplyReceiptInput {
  admin: SupabaseClient;
  graph: { getAttachmentBytes: typeof getAttachmentBytes };
  accessToken: string;
  userId: string;
  message: Pick<MailMessage, "id" | "graph_id" | "received_at" | "attachments">;
  receipt: NonNullable<MailUnderstanding["receipt"]>;
  decision: "business" | "personal" | "ask";
  decidedBy: "assistant" | "vendor_rule";
}
export async function applyReceipt(input: ApplyReceiptInput): Promise<void>;
```

Behaviour:
- Upserts one `mail_receipts` row on `(user_id, mail_message_id)` (a repeat does nothing).
- `business`: unless an expense with the same user, `vendor_key`-equal vendor, `expense_date` and `total_amount` already exists, inserts `receipt_expenses` via `receiptExpenseRow` (date = `receiptDate` or the Atlantic day of `received_at`; `tax_amount` = parsed `hst` or null; `category_key`; `notes` "From email"), storing the first PDF or image attachment (not inline) in the `receipts` bucket at `<userId>/<uuid>.<ext>` and setting `receipt_path`. Sets `mail_receipts.expense_id`.
- `personal` and `ask`: the `mail_receipts` row only.
- Records the part `receipt`: the `mail_receipts` insert and the expense insert.
- Amounts: parse the validated strings ("$1,234.50" → 1234.5); an unparsable total makes the decision `ask`.

- [ ] **Step 1: Failing tests:** business inserts one expense with tax as printed and `notes` "From email", no `source` key; HST null stays null (never computed); an existing same-vendor same-day same-total expense blocks a second; personal writes only `mail_receipts`; ask writes only `mail_receipts`; a repeat call writes nothing new; an image attachment is uploaded and its path set.
- [ ] **Step 2–4:** RED, implement, GREEN.
- [ ] **Step 5:** Commit `feat(mail): receipts from email (business, personal, ask)`.

### Task 7: Wire into the 5-minute run

**Files:** Modify `apps/web/lib/mail/sync.ts`, `apps/web/app/api/cron/mail-sync/route.ts`, `apps/web/app/(app)/assistant/assistant-content.tsx` (or its data loader) ; test `apps/web/lib/__tests__/mail-sync.test.ts` (extend).

**Interfaces:**
- `MailSyncDeps` gains `apply: (row: MailMessage, understanding: MailUnderstanding, ctx: { userId: string; ownAddresses: string[]; accessToken: string }) => Promise<void>`.
- `MailSyncDb` gains `markApplied(id, appliedAt)`, `markApplyFailed(id, error, attempts)`, and `listUnapplied(userId, limit)`: understood, `applied_at` null, `apply_attempts < 3`, oldest first.
- `MailSyncResult` gains `applied` and `applyErrors`.
- After `markUnderstood`, call `apply` in its own try: success → `markApplied`; throw → `markApplyFailed` with `apply_attempts + 1` (the row stays `understood`). Before claiming new mail, each run retries up to 5 rows from `listUnapplied`.
- Route: `apply` builds `ApplyMessageDeps` with `getAttachmentBytes` and `applyReceipt`; the heartbeat note adds `, N applied` and `, N apply errors`. The route header comment says writes are now on.
- Assistant page: an email with `apply_error` and 3 attempts shows "Couldn't act on this email" under it.

- [ ] **Step 1: Failing tests:** an understood row is applied and marked; an apply throw leaves status `understood`, `apply_attempts` 1, and the next run retries it; at 3 attempts it is not retried; a failed apply does not count as an understanding error; a run past its deadline does not start a retry.
- [ ] **Step 2–4:** RED, implement, GREEN. Then the whole suite for `lib/mail` and `lib/__tests__/mail-*` plus `npx tsc --noEmit -p .` (inside `apps/web`) and `pnpm -w lint` if the repo has it: all pass.
- [ ] **Step 5:** Commit `feat(mail): act on understood mail in the 5-minute run`.
