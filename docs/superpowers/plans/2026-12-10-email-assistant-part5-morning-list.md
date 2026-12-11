# Email Assistant Part 5, Piece 3: The Morning List: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each morning Andrew sees what the email assistant did since yesterday, on the web dashboard and in the phone briefing: questions first (business or personal receipts, unsure matches, discrepancies, condition notes), then the changes grouped by email, each with Undo; he can answer receipt questions there and mark the list done.

**Architecture:** One server-side builder (`buildMorningList`) reads the email assistant's ledger rows, open flags, `ask` receipts and drafts since a cut-off and returns a plain JSON view. Two routes using `getRequestUser` serve both web and phone: `GET /api/assistant/morning-list` and `POST /api/assistant/receipt-answer`; plus `POST /api/assistant/morning-list/done`. Undo reuses `POST /api/ai-activity/undo`, called per part in a safe order. A web card on the dashboard and on `/assistant`, and a section on the phone briefing screen, render the view.

**Tech Stack:** Next.js 16 route handlers and client components, Expo (React Native) phone app, Supabase, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-email-assistant-part5-act-on-mail-design.md`, section "Morning list (build step 7)" (approved; Andrew "Go ahead"). Parent design section 8.

## Global Constraints

- Worktree `worktrees/assistant-part5c`, branch `feat/assistant-morning-list`. Never checkout or reset the primary tree.
- The list covers the last 24 hours or everything since Andrew last pressed "Done" (`user_settings.assistant_list_done_at`), whichever starts EARLIER. Undone writes, answered receipt questions and dismissed flags drop off.
- Order: questions first (receipts with `decision='ask'` not yet answered; open flags of kind `unsure_match`, `discrepancy`, `condition_email`, `signing_link`), then one entry per email (grouped by the Graph message id in `tool_call_id`, newest first), each listing its changes in plain words (`describeAction`), "Reply drafted" when `draft_state='created'`, and a "Tax related" tag when any write touched `transactions` or `receipt_expenses`.
- Undo on an email undoes its undoable parts in this order: `expense`, `memory`, `timeline`, `deal`, `people`, `client` (a created client last). One click; the first refusal stops and shows its message. Parts that can't be undone (documents, flags, receipt records) are not offered.
- Receipt answer: "Business" or "Personal", with "Always for this vendor" ticked by default. Business needs a category: the receipt's stored `category_key`, else Andrew picks one (from `RECEIPT_CATEGORY_GROUPS`). Business creates the expense exactly as piece 1 does (HST only as printed, `notes` "From email", never `source` or `statement_line_id`, deterministic id `expense`/0, recorded under part `expense` so it can be undone). The `mail_receipts` row becomes `decided_by='andrew'`. With "always", upsert `vendor_rules` and settle every other unanswered `ask` receipt of the same `vendor_key` the same way (business ones without a category stay `ask`). Any `receipt_question` alert for a settled receipt is removed from Outlook (`deleteAlert`, 404 fine) and marked `cleared`.
- Dismissing a flag from the list uses the existing flag dismissal and also removes and clears its `flag` alert.
- All new routes use `getRequestUser`; writes to server-only tables (`mail_receipts`, `vendor_rules`, `assistant_alerts`) use the admin client scoped by that user id. Never trust a user id from the request body.
- Phone: new strings in English and fr-CA only (`GUARDED_LOCALES` rule); phone code never imports apps/web; shared helpers live in `packages/core/lib`.
- No email body text in logs. No em or en dashes in user-facing strings. Dates print with `APP_TIME_ZONE`.
- Migration `00209`, applied with Supabase MCP `apply_migration` (project `wlxkvnbncfzkmxzexgxt`) once its test passes.
- Tests use made-up data; inside `apps/web`: `npx vitest run <path>`; phone: the app's existing test runner if one covers the touched code. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. Undo of an email whose assistant created a new client: memory, then timeline, then client must all go through (piece 1's tests proved the order); a refusal midway leaves a clear message, not a half-undone mystery. Test in Task 3.
2. Answering "Business" twice (double tap, or web and phone) creates one expense. Test in Task 2.
3. A receipt answered on the phone disappears from the web list and its Outlook alert is gone. Test in Task 2.
4. Another user's receipt id or flag id in a request body is refused. Test in Tasks 2 and 3.
5. Nothing from the deal backfill or from piece 1's migration stamping shows up as "did since yesterday" (only `tool_name='emailAssistant'` rows in the window). Test in Task 1.

---

### Task 1: Migration 00209 and the list builder

**Files:** Create `apps/web/supabase/migrations/00209_assistant_list_done.sql`; create `apps/web/lib/mail/morning-list.ts`; tests `apps/web/lib/__tests__/assistant-list-migration.test.ts`, `apps/web/lib/__tests__/mail-morning-list.test.ts`.

**Produces:**
- `user_settings.assistant_list_done_at timestamptz null`.
- In a new core file `packages/core/lib/morning-list-types.ts` (shared with the phone):

```ts
export interface MorningQuestion {
  kind: "receipt" | "unsure_match" | "discrepancy" | "condition_email" | "signing_link";
  id: string;            // mail_receipts.id or assistant_flags.id
  title: string;         // "Business or personal? Staples $45.20" or the flag title
  detail: string | null; // flag quote / receipt date
  categoryKey: string | null; // receipts only
  vendor: string | null;      // receipts only
}
export interface MorningEmailEntry {
  graphId: string;
  who: string;            // client or sender display name
  subject: string;
  receivedAt: string;
  lines: string[];        // describeAction per undoable or recorded action, plain words
  replyDrafted: boolean;
  taxRelated: boolean;
  undoParts: string[];    // tool_call_ids in undo order; empty when nothing undoable remains
}
export interface MorningList { since: string; questions: MorningQuestion[]; emails: MorningEmailEntry[] }
```

- `buildMorningList(admin: SupabaseClient, userId: string, now: Date): Promise<MorningList>` in `apps/web/lib/mail/morning-list.ts`, using `groupWritesIntoActions`, `describeAction`, `actionUndoBlocker` from core to decide which parts are still undoable.

- [ ] **Step 1: Failing tests:** migration adds the column; builder: cut-off = earlier of 24 h ago and done_at; only `emailAssistant` rows; questions before emails; an undone action drops out; answered receipt and dismissed flag drop out; undo order expense, memory, timeline, deal, people, client; taxRelated set by a `transactions` or `receipt_expenses` write; replyDrafted from `draft_state`; user scoping on every query.
- [ ] **Steps 2–4:** RED, implement, GREEN. **Step 5:** controller applies 00209. **Step 6:** commit `feat(assistant): morning list builder`.

### Task 2: Receipt answers

**Files:** Create `apps/web/lib/mail/receipt-answer.ts`; route `apps/web/app/api/assistant/receipt-answer/route.ts`; test `apps/web/lib/__tests__/mail-receipt-answer.test.ts`.

**Produces:** `answerReceipt(deps: { admin; userId; now; tokenForUser; deleteAlert }, input: { receiptId: string; decision: "business" | "personal"; always: boolean; categoryKey?: string }): Promise<{ ok: true; settled: number } | { ok: false; error: string }>`; the route parses and validates the body (zod), calls it with the `getRequestUser` id, returns 200 / 400 / 401 / 404.

- [ ] **Step 1: Failing tests:** business with stored category creates one expense (ledger part `expense`, undoable by `actionUndoBlocker`); a second identical call creates nothing new; business without category and no `categoryKey` → `{ ok:false, error:"Pick a category for this expense." }`; personal creates no expense; always → vendor rule upserted and two other `ask` receipts of the same vendor settled; another user's receipt id → not found; the sent `receipt_question` alert is deleted and cleared; an Outlook failure still saves the answer (alert stays, logged by id).
- [ ] **Steps 2–4:** RED, implement (reuse piece 1's expense insert: extract the shared insert from `apply-receipt.ts` into an exported function rather than copying it), GREEN. **Step 5:** commit `feat(assistant): answer business or personal`.

### Task 3: Routes for the list, done, and flag dismissal

**Files:** `apps/web/app/api/assistant/morning-list/route.ts` (GET), `apps/web/app/api/assistant/morning-list/done/route.ts` (POST), extend `apps/web/lib/actions/mail-review-actions.ts` `dismissFlag` (or a shared lib function it and a new `POST /api/assistant/flags/dismiss` call) to clear the flag's alert; tests alongside.

- [ ] **Step 1: Failing tests:** GET returns the builder's JSON for the request's user; 401 without a user; done sets `assistant_list_done_at = now`; dismissing a flag clears its alert; another user's flag id is refused. A pure helper `undoSequence(entry)` returns the tool_call_ids in order, and a client-side runner `runUndoSequence(ids, postUndo)` stops at the first non-ok result and returns its message (tested with a fake `postUndo`; place it in `packages/core/lib` so web and phone share it).
- [ ] **Steps 2–4:** RED, implement, GREEN. **Step 5:** commit `feat(assistant): morning list routes`.

### Task 4: Web card

**Files:** Create `apps/web/components/assistant/morning-list-card.tsx`; render it at the top of the dashboard's Today zone (`dashboard-content.tsx`, without changing other cards) and at the top of `/assistant`.

Behaviour: fetches `GET /api/assistant/morning-list`; shows "What I did since yesterday" with the since time; questions first (receipt: Business / Personal buttons, "Always for this vendor" checkbox ticked, a category select when the receipt has none; flag: its title, detail, Dismiss); then emails (who, subject, lines, "Reply drafted", "Tax related" tag, Undo button running `runUndoSequence` against `/api/ai-activity/undo`); a "Done" button; empty state "Nothing new from your email since yesterday." Refreshes after each action. Accessible buttons with labels; no em dashes.

- [ ] **Step 1: Failing tests:** the pure view helpers the card uses (labels, ordering, empty state text) in `apps/web/lib/__tests__/morning-list-view.test.ts`.
- [ ] **Steps 2–4:** RED, implement, GREEN; `npx tsc --noEmit -p .`; eslint on touched files. **Step 5:** commit `feat(assistant): morning list on the dashboard`.

### Task 5: Phone section

**Files:** `apps/mobile/app/(app)/profile/briefing.tsx` (new section above the severity groups), `apps/mobile/stores/data-store.ts` (fetch `GET /api/assistant/morning-list` with the Bearer token, cache like `briefings`), phone strings in en and fr-CA.

Behaviour matches the web card, compact: questions with Business / Personal (category picker only when needed, reuse the existing ExpensesView picker by moving it to a shared phone component), emails with Undo (shared `runUndoSequence`, POST `/api/ai-activity/undo` with the Bearer token), Done.

- [ ] **Step 1: Failing tests** for the store fetch and any pure helpers (use the phone app's existing test setup; if none covers stores, test the pure helpers only and say so).
- [ ] **Steps 2–4:** RED, implement, GREEN; the phone app type-check (its tsconfig) passes. **Step 5:** commit `feat(mobile): morning list in the briefing`.
