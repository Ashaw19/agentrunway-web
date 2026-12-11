# Email assistant part 5: act on new mail (design)

Date: 2026-12-10. Owner: Andrew (sole user). Parent design: `2026-12-10-email-assistant-design.md` (approved), build-order steps 5, 6 and 7. Status: draft for Andrew's approval.

## Why

Andrew: "I demand a program that takes as much work off my plate as possible." Parts 1 to 4 taught Agent Runway (AR) to read his Outlook mail every 5 minutes, work out who and which deal each email is about, file a deal's documents (on the one-off deal backfill only), and read agreements for conditions. New mail is understood but nothing is done with it: the understanding sits on the Assistant page for review. This part makes AR act on what it reads.

He confirmed on 2026-12-10 the example of what "acting" means: when a client like Brett Duncan emails, his profile is updated (deal details and personal ones; a tournament mention becomes a follow-up to ask how it went), a reply is drafted in Outlook Drafts and his phone is alerted, unanswered email is caught, receipts are filed as business or personal (asking when unsure), and each morning he sees what AR did with an undo on each item.

## Goals

1. Every relevant new email updates AR on its own: the client's timeline, new clients and leads, personal details with follow-ups, deal fields, deal documents, the people on the deal, and receipts.
2. When a reply is owed, a reply draft sits in Outlook Drafts and his phone alerts him.
3. An email that still has no reply after 2 business days alerts him again.
4. Each morning AR shows what it did since yesterday, each item with undo, questions first.

## Non-goals

- Sending anything. AR has no send permission (`Mail.Send` is not in `MS_SCOPES`) and never will in this part.
- Old mail. Only mail received after the assistant started (Andrew chose "start fresh"); the per-deal backfill keeps its own narrower rules.
- iOS push. Alerts stay as Outlook calendar events until the Apple membership is active.
- Screen layout work (separate project).
- Texts. Drafting SMS is in the parent design but no email in this part produces one; left for later.

## Anti-goals

- Any message reaching a client without Andrew pressing Send.
- A silent wrong write: every change shows in AI activity, and every change that can be undone can be undone from the morning list.
- A figure the model invented. Amounts and dates keep the existing rule: a quote from the email containing them, or they are dropped (`validateUnderstanding`).
- Personal mail turning into business records. A friend, family member or Andrew's own lawyer on a personal matter never becomes a client, a work contact, a task or an expense.
- Changing a deal on a client's word. Deal changes follow Andrew's discrepancy rule (below).
- Calendar clutter: an alert whose email has been answered is removed.

## Approaches considered

1. **Act inside the existing 5-minute run, one "apply" step per understood email (chosen).** Right after an email is understood, an apply step turns the understanding into writes through the existing core writers, records each write in the AI ledger, and makes the draft and alert. Same queue, heartbeat, budget and daily cap as today. Reuses the backfill's filing, people and flag code.
2. **A separate apply cron reading understood mail.** Cleaner separation, but a second schedule, token handling and heartbeat for no gain at Andrew's volume (about 30 emails in the first day), and a delay between understanding and acting.
3. **Write from the model directly with tools.** Rejected: the parent design forbids model tools on email content (prompt injection), and validation would move into the model.

## The design

### Where it runs

`runMailSync` gains an apply step after `markUnderstood`, for inbox and sent mail, in its own try so a failed apply never loses the understanding. A new `mail_messages.applied_at` (and `apply_error`) records it; mail understood before this ships is never applied (start fresh), so the column is stamped for existing rows in the migration. Apply is safe to repeat: each part checks the ledger for its own writes on that email and skips if they exist. A failed apply is retried on the next two runs, then left with `apply_error` and shown on the Assistant page. Every write goes through `recordAssistantWrites` under new parts, so each email's changes undo separately: `timeline`, `client`, `memory`, `deal`, `receipt`, `draft`, plus the existing `documents`, `people`, `flags`. Tables added to its allow-list: `clients`, `contact_activities`, `client_notes`, `contact_tasks`, `pipeline_deals`, `transactions`, `mail_receipts`, `vendor_rules`. Trigger side effects (the client's `last_contact_at` moved by a timeline insert) are recorded as their own update in the same part, as `TRIGGER_SIDE_EFFECTS` requires, so undo restores them.

### Who an email is about

- Matched client (from the existing candidates): use it.
- New person, sender role `client` or `new_lead`, inbox only: create the client with `writeClient` (lead source "email"); a name clash returns `duplicateOf` and that client is used instead. No consent record is written (consent rows can't be undone; outreach stays gated until Andrew records consent).
- Sender role `personal`: nothing is written beyond the understanding, ever.
- Work contacts (lawyers, lenders, co-op agents, inspectors, admin): created and linked only when the email is tied to a deal, with the existing `linkPeopleFromEmail`. Never a client.
- Low confidence on the contact: log the timeline entry on the best guess and raise an `unsure_match` flag (parent design rule), but write no personal note, task or client change on a guess.
- Low confidence on the deal: no deal-field change; documents are filed on the best guess with an `unsure_match` flag, as the backfill does.

### What gets written

| From the email | Written to | Writer |
|---|---|---|
| Any email to or from a client (inbox and sent) | Timeline entry, type email, one line: "Email from/to Brett: <subject>" | `writeContactActivity` |
| Personal detail | `client_notes` line with the quote's gist; if it has a follow-up date, a task "Ask Brett how the tournament went" due that day | inline insert (as the chat tool does), `writeContactTask` |
| Attachments on a deal email | Deal documents, filed and read as today | `fileEmailAttachments` (now also for new mail) |
| E-signature notice with a link only | Signing flag | `signingFlag` / `raiseFlags` |
| Closing date | Deal's closing date, by the rule below | `writeDealCloseDate` (open deals) and a new core writer for a transaction's `date` (closed deals) |
| Price | Never written from an email (offers and counters go back and forth; the signed agreement governs). A price that differs from AR's raises a flag | `raiseFlags` |
| Condition fulfilled or waived (stated in an email) | Not a condition change (signed documents govern, part 4). If no matching signed Fulfillment or Waiver is on file, a flag: "Email says financing is waived. No signed waiver on file yet." | `raiseFlags` |
| Receipt | Business, personal or a question (below) | new |

Possession date has no column; it is noted on the timeline only.

### Deal changes (Andrew's discrepancy rule)

Applies to the closing date only. The understanding gains, per fact, `statesChange: boolean`: true only when the email itself says the date changed ("closing has been moved to March 20"), not when it repeats a date or quotes an older message. Inbox mail only: Andrew's own sent mail logs the timeline and never changes a deal (forwards and quoted threads would read as new). Then:

- Closing date empty in AR: fill it.
- Same date: nothing.
- Different and the email states the change, from a lawyer, lender, mortgage broker, brokerage admin or co-op agent: apply it, keep the quote as the reason in the ledger. On a closed deal only the `date` column changes (stamp `edited_at`); every figure built from it (tax year, cash method, totals) is computed from the columns when read, so nothing else is written. Closed-deal changes are called out in the morning list as tax-relevant.
- Different and the email does not state a change, or the sender is a client or anyone else: change nothing; raise a `discrepancy` flag with both dates and the quote, plus an alert.

### Receipts: business, personal or ask

New table `mail_receipts` (one per email with a validated receipt): vendor, total, HST as printed, date, quote, attachment path, `decision` (`business`, `personal`, `ask`), `expense_id`. New table `vendor_rules` (vendor key, business or personal), written when Andrew answers.

- A `vendor_rules` entry decides first. Otherwise the model's `businessOrPersonal`.
- Business: a `receipt_expenses` row (vendor, date, total, HST only as printed, the PDF attachment as `receipt_path` if there is one, `source` "email"), category from the existing statement-import merchant rules when one matches, else uncategorised (which the existing "needs a category" surfaces pick up). Before inserting, a same vendor, same date, same total expense blocks a duplicate.
- Personal: recorded in `mail_receipts` only, never an expense.
- Ask: recorded and held outside `receipt_expenses` until Andrew answers in the morning list ("Business" / "Personal", with "Always for this vendor" ticked by default). His answer creates the expense or not, writes the vendor rule, and settles any other held receipts from that vendor the same way. Receipts already decided are left alone.
- Undo: an automatic business expense is undoable like any AI write (the row is deleted; the stored PDF stays). The expense row must not set a column undo refuses (`source`, `statement_line_id`). `mail_receipts` and `vendor_rules` are not undoable (`UNDO_EXCLUDED`, with the reason). Andrew's own answers are his actions, not AI writes, and are not in the ledger; he can change a vendor rule's answer by answering again.

### Drafts and alerts (build step 6)

- Reply owed, inbox, sender role client, new lead, co-op agent, lawyer, lender, mortgage broker, brokerage admin, inspector, appraiser, contractor or other. Never for personal mail, receipts or e-signature notices: AR creates a reply draft in the thread through Graph (`createReply` with the draft text, saved to Drafts; never `send`). The draft text is the validated `draftReply` (no em dashes, signed "Andrew").
- Then an Outlook alert (existing `createAlert`): "Reply drafted for Brett Duncan", the draft, a link to it in Outlook, and a link to the client in AR. Alert at now + 5 minutes, or 7:30 a.m. Atlantic if the email arrives between 9 p.m. and 7 a.m.
- `mail_messages` stores the draft id and alert event id. One email never gets two drafts: before creating one, AR checks the stored id, and if a previous attempt may have died mid-call it looks in Drafts for a draft in that conversation first. When Sent Items shows Andrew's reply in the same conversation, the alert event is deleted. The draft itself is left alone (Outlook removes it when he sends it).
- Unanswered: each run checks inbox mail marked reply owed with no message from Andrew in that conversation since. After 2 business days counted from when the email arrived (Atlantic, weekends skipped; holidays are not skipped, no holiday calendar exists in AR) it raises one more alert, "Still waiting on a reply: Brett Duncan", pointing at the same draft (making one if the first failed). Once per email.
- Discrepancy and "Business or personal?" items alert too, at the same quiet-hours rule.

### Morning list (build step 7)

The dashboard briefing gains "What I did since yesterday", read from the email assistant's `ai_run_writes` and open flags:

1. Questions first: "Business or personal?" receipts, unsure matches, discrepancies.
2. Then changes grouped by client or deal: "Brett Duncan: logged 2 emails, noted 'tournament this weekend', follow-up Monday. Reply drafted." Tax-relevant closed-deal changes are marked.
3. Each line has Undo (the existing `POST /api/ai-activity/undo` per part) and a link.

It shows the last 24 hours, or everything since Andrew last pressed "Done" on the section (a per-user timestamp), whichever is longer. Undone writes, answered questions and dismissed flags drop off. The phone's briefing route returns the same list (glance and respond fit the phone scope).

## Build order (each its own pull request)

1. **Act on new mail:** apply step, client and timeline, personal details and follow-ups, deal facts with the discrepancy rule, documents and people for new mail, receipts with ask. Visible on the AI activity page with undo.
2. **Drafts and alerts:** Outlook reply drafts, alerts with quiet hours, alert removal on reply, unanswered after 2 business days.
3. **Morning list:** dashboard section on web, the same data on the phone briefing, answering receipt questions there.

## Calls made by Claude (Andrew to check)

- Email can change a deal's closing date only, and only when a lawyer, lender, mortgage broker, brokerage admin or co-op agent says it changed; a client's email or a differing date without an explanation raises a flag. Prices are never changed by email.
- Andrew's own sent mail never changes a deal.
- Personal mail gets no draft and no alert.
- New clients come only from emails the model reads as a client or a new lead; personal mail never creates anything.
- No CASL consent is recorded automatically.
- An emailed "condition waived" never changes a condition; the signed document does.
- Quiet hours 9 p.m. to 7 a.m. Atlantic, alerts move to 7:30 a.m.
- Business receipts become expenses automatically with HST only as printed.

## Left to the builder

Table and column names beyond those named; the price and closing-date writer's exact shape (in `packages/core/lib/record-writers.ts`, shared with the phone); the Graph draft call details; how the apply step and the existing backfill share code; the merchant-rule lookup; test fixtures (made-up data only).
