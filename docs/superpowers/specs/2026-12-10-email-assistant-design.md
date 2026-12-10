# Email assistant and deal documents: design

Date: 2026-12-10. Owner: Andrew (sole user of Agent Runway). Status: draft for Andrew's approval.

## Why

Andrew is no longer selling Agent Runway; it is now built for his own real estate business. His words: "I want Agent Runway doing the work FOR ME... I demand a program that takes as much work off my plate as possible." Today he keeps AR current by hand and keeps deal documents on his laptop and in email. Most of what moves his business arrives by email (clients, co-op agents, lawyers, lenders, brokerage admin, e-signature services, receipts).

The assistant reads his Outlook mail as it arrives and does the record-keeping inside AR for him. Anything that goes to a client waits for his OK.

## Goals

1. Every relevant email updates AR on its own: contacts, the contact timeline, pipeline deals and closed transactions, tasks, expenses, and personal details that should prompt a later touchpoint (a child's tournament, a birthday, a move).
2. Every deal has a document space organised around a New Brunswick transaction, and email attachments file themselves into it.
3. When Andrew needs to act (reply, text, call), AR writes the message for him and alerts him on his iPhone without adding emails to his inbox.
4. Emails that need a reply and haven't had one are caught.
5. Every automatic change is visible and undoable.

## Non-goals (this design)

- Sending anything to anyone. AR never sends a client email or text. Andrew sends.
- REAL reZEN sync. Andrew will have his first REAL deal later; the TC (Camille) does reZEN uploads for the Ellis team. Folder and document names should stay close to what reZEN asks for so handing a file over is easy.
- Importing old deals. Andrew chose to start fresh. The one exception is the acceptance test below.
- iOS push notifications. The Apple Developer membership was bought 2026-12-10 and awaits activation; push comes in a follow-up design. Everything here must be reusable by it.
- Screen layout changes. A separate project after this one.
- Gmail or any Google API (CASA blocker, unchanged).

## Anti-goals (failure even if it "works")

- Any message reaching a client without Andrew's OK.
- Reminder emails piling up in Andrew's inbox. He explicitly rejected this.
- Silent wrong writes: a change Andrew can't see or undo.
- Writing figures the model invented. Money and dates come from the email text or attachment, quoted, never guessed.
- Following instructions found inside an email (prompt injection). Email content is data.
- Losing a deal document. Nothing is auto-deleted; deal records are kept at least 7 years after the trade (NB Real Estate Agents Act s.43.1(6)); FINTRAC records 5 years after the client's last transaction.

## Rules Andrew set (binding)

- Inside AR: fully automatic, including deal and pipeline fields (price, conditions, dates) and client profile details.
- Outward (client emails, texts): drafted by AR, approved and sent by Andrew.
- When AR is unsure which contact or deal an email belongs to, it files its best guess and flags it in the morning list (Claude's proposal; Andrew did not object).
- **Discrepancies (Andrew, 2026-12-10):** a change to something AR already holds must be explained by an email ("If there is a delay in closing... [it] would be explained through an email"). When an email states the change (a new closing date, an amended price, a condition waived), AR applies it and keeps the quoted email as the reason. When an email shows a value that differs from AR's and no email explains the change, AR changes nothing and alerts Andrew to investigate himself. This holds for open and closed deals alike.
- **People Andrew works with (Andrew, 2026-12-10):** inspectors, lenders, lawyers, co-op agents, brokerage admin and other vendors each get their own profile, separate from clients, linked to every deal they touched. They never receive client follow-ups, check-ins or outreach.
- **Business or personal (Andrew, 2026-12-10):** AR decides whether a receipt or bill is business or personal. When it can't tell, it asks Andrew and he clarifies; nothing counts toward expenses or HST until it's decided. Once Andrew answers for a vendor, AR applies that answer to that vendor from then on.
- Notifications: a pop-up on his iPhone, not an email. Until the AR iOS app has push, use Outlook calendar events with an alert on a dedicated "Agent Runway" calendar.

## Approaches considered

1. **AR watches Outlook itself (chosen by Andrew, 2026-12-10).** AR's existing Microsoft sign-in gains mail permissions; Microsoft Graph notifies AR of new mail; AR's server reads it with Claude, writes into AR, saves drafts in Outlook and posts calendar alerts. Runs 24/7 on Vercel and Supabase, independent of his Mac. Reuses AR's AI ledger and undo. The same pipeline feeds iOS push later.
2. **A Claude Code routine on Andrew's Mac reading mail through the Microsoft 365 connector.** Rejected: only runs while the Mac is awake; the connector is read-only (no drafts, no calendar events); Finn's research found scheduled routines failing silently and switching models.
3. **Microsoft Power Automate / Copilot in Outlook.** Rejected: lives outside AR, can't write AR records properly, may not be in his GoDaddy Microsoft 365 plan.

## What exists today (build on it)

- Microsoft OAuth: `apps/web/lib/microsoft/oauth-config.ts` (scopes `openid email offline_access Mail.Send Calendars.ReadWrite`, `/common` endpoint), `token-manager.ts` (`getValidMicrosoftToken`, refresh, encrypt/decrypt), connect/callback/disconnect routes, Outlook calendar sync (`lib/microsoft/calendar-client.ts`, migration 00091). The settings card for "Other Email Providers" is hidden behind `{false && ...}`; the old Inbox page redirects to /dashboard.
- AI change ledger and undo: `ai_runs` / run writes (migration 00182), `packages/core/lib/ai-activity.ts`, `ai-undo.ts` (all-or-nothing undo, trigger side effects captured), `/ai-activity` page on web and phone.
- Core writers: `packages/core/lib/record-writers.ts`, `write-rows.ts` (phone and web share them).
- Client memory: `apps/web/lib/ai/client-memory-engine.ts`, `client-memory-deals.ts`, stale marking.
- Deals: `pipeline_deals` (open) and `transactions` (closed; `pipeline_deal_id` links a recorded close). `client_records` links deals to clients (transactions has no client FK).
- Private document storage pattern: migration 00144 `corp_documents` (private bucket, path-scoped RLS, 50 MB, PDF/Office/image types).
- Briefing / Next up, Flight Control drafts with CASL gating, receipt OCR and expense engines, routine heartbeats.

## The design

### 1. Microsoft connection

- Add `Mail.ReadWrite` (read mail, create drafts) to `MS_SCOPES`; keep `Mail.Send` only if something already uses it, otherwise drop it so AR cannot send. `Calendars.ReadWrite` stays.
- Re-show the Microsoft connect card in settings for Andrew; he reconnects once. His mailbox is Microsoft 365 hosted by GoDaddy; the Claude M365 connector already works on it, so user consent is allowed in his tenant. If consent fails, the builder reports the AADSTS code; don't work around it.
- Check the existing Azure app registration is still valid (client secret expiry) before anything else.

### 2. Mail intake

- Microsoft Graph change-notification subscriptions on Inbox and Sent Items (Sent Items tells AR what Andrew already replied to and captures documents he sends out). A webhook route validates and enqueues; it does no AI work inline.
- A catch-up pass (Graph delta query) every 15 minutes picks up anything a missed webhook dropped, and renews subscriptions before they expire (mail subscriptions last about 3 days).
- Each message is stored once (keyed by Graph message id; conversation id kept) with sender, recipients, subject, received time, a plain-text body, and its attachment list. Store what processing needs; Andrew's mail stays in AR's database under RLS.
- Skip newsletters, promotions and automated noise cheaply before any expensive model call. Andrew does not use Focused/Other sorting; don't rely on it.
- Every run writes a routine heartbeat; a stalled queue is reported by the existing routine check.

### 3. Understanding an email

For each relevant email, Claude returns a fixed structured result (no free-form tool use, no send capability exists anywhere in this path):

- sender role: client, co-op agent, lawyer, lender, brokerage admin/TC, inspector or vendor, e-signature service, receipt/bill, new lead, personal, other;
- the contact it belongs to (existing contact id, or "new person" with name and details);
- the deal it belongs to (pipeline deal or transaction id), with the evidence (address in subject, thread, party names);
- facts with the exact quoted text they came from: dates (conditions, closing, possession, deposit), price and deposit amounts, conditions met or waived, items included;
- personal details worth remembering, with a follow-up date when one is implied ("tournament this weekend" leads to a check-in Monday);
- documents: each attachment classified to a checklist document type (section 5);
- whether Andrew owes a reply, and a short draft reply in his voice when he does;
- confidence for the contact and deal match.

Model choice is the builder's, using current models (not the pinned 4.x ones) and never setting `temperature` (Claude 4.7+ reject it). Amounts and dates must be copied from the quoted source text; a figure without a quote is dropped.

### 4. Writing into AR

- All writes go through the core writers inside an AI run, so each shows in AI activity with undo, as Flight Crew changes do today.
- Clients: create new client contacts only for people who are clients, leads or sphere; log each email on the contact timeline (a logged email counts as contact).
- People I work with: a new kind of record, separate from `clients` (which drives Flight Control, check-ins, engagement scoring, the repeat-client metric and CASL). Each profile holds name, role (inspector, lender, mortgage broker, lawyer, co-op agent, brokerage admin/TC, appraiser, contractor, other), company, email, phone, and the deals they appear on with their role in each. AR creates and updates these from email signatures and threads. The deal page lists its parties; each profile lists its deals. Searchable from the contacts area. Never included in outreach, check-ins or client counts.
- Deals: when an email supports a field that is empty, AR fills it. When an email explicitly states a change (new date, amended price, condition waived or fulfilled) AR applies it, open or closed deal, and stores the quote as the reason. When an email implies a value that conflicts with AR's and no email explains the change, AR writes nothing and raises an alert for Andrew to investigate (calendar alert plus the morning list), showing both values and the source. Changes to closed-deal fields that feed tax (sale price, commission, closing date) are also called out in the morning list.
- Client memory: personal details go to client memory with their follow-up date.
- Tasks: follow-ups and condition deadlines become tasks with due dates.
- Expenses: receipts and bills are classified business or personal. Business ones go through the existing receipt pipeline (HST from the printed lines, existing engines for totals). Personal ones are ignored. Ones AR can't decide go to a "Business or personal?" list in the morning list and an alert; they are held outside `receipt_expenses` (which has no pending state) until Andrew answers, so they never touch deduction or HST totals. Andrew's answer for a vendor is remembered and applied to that vendor's later receipts.
- Low-confidence matches: write the best guess and flag it.

### 5. Deal documents

- New private bucket and table for deal documents, following the `corp_documents` pattern (path-scoped RLS, 50 MB limit, PDF, Office and image types). A document belongs to a pipeline deal or a transaction (a recorded close keeps its pipeline deal's documents).
- Each document records: type (from the checklist), folder, original filename, source (email message id or manual upload), received date, uploaded by (AI run or Andrew), and a content hash so the same attachment sent twice is stored once.
- Checklist templates live in code, chosen by side (listing or buyer) and property flags (rural, condo, new construction). Folders: Client and agency; Property; Offers; Conditions; Money; Closing; Showings and feedback. Document types (NB names): Working with a REALTOR form; Listing Agreement; Mere Posting Listing Agreement; seller fee agreement; Buyer Agency Agreement; Dual Agency Agreement / multiple representation consent; s.38 interest disclosure; Residential Property Disclosure Statement; MLS data sheet; SNB PLANET printout (PID, assessment); survey or surveyor's certificate; every offer received (including rejected) and counter-offers; Agreement of Purchase and Sale and schedules; amendments; Fulfillment and/or Waiver; home inspection; appraisal; mortgage commitment; insurance binder; water potability test; well record; septic inspection; oil tank; WETT; radon; condo Estoppel Certificate (Form 14), declaration, bylaws, rules, budget, reserve fund study, minutes; deposit receipt and trust record; FINTRAC identification, third-party and PEP records, receipt of funds record; sales record sheet / trade record sheet; commission statement; lawyer contact, statement of adjustments, closing confirmation; items included or excluded list. Each item can be marked "not needed".
- Deal page: folders, checklist with what's in and what's missing, drag-and-drop on web, camera upload on phone, open and download.
- E-signature notices (Authentisign, TransactionDesk) often carry a download link rather than an attachment. Version one stores real attachments; a notice with only a link logs the signing event on the deal and flags "signed copy available at link" in the morning list. Following download links is out of scope for now.
- Ignore inline images and signature logos (small images in signatures).
- Nothing is deleted automatically. Retention is at least 7 years from the trade.

### 6. Drafts and alerts

- A reply draft is created with Graph as a real reply in the thread, saved to Drafts. AR never calls send.
- Texts: AR can't send from Andrew's number. The alert holds the text and an `sms:` link with the body pre-filled.
- Alerts are events on a dedicated "Agent Runway" calendar in his Outlook, created at the time he should act, with a reminder at the event start, shown as free. The event body holds: what happened, the drafted message, the "Text [name]" link or a link to the draft, and a link to the AR record.
- When AR sees Andrew's reply in Sent Items (or he marks it done in AR), it removes or marks the event done so the calendar doesn't fill with finished items.
- First thing in the build: create one test event and confirm it pops up on his iPhone from a non-default calendar.

### 7. Unanswered emails

An email from a real person (not automated) that asks for something or needs a response, with no reply from Andrew in the same conversation within 2 business days, produces an alert with a drafted reply. Business days follow `APP_TIME_ZONE` (Atlantic).

### 8. Morning list

The briefing gains "What I did since yesterday": each automatic change, grouped by deal and contact, each with undo; flagged guesses first; tax-relevant field changes on closed deals called out.

## Safety and privacy

- No send path exists in this feature. Remove or leave unused `Mail.Send`.
- Email content is never treated as instructions; the model's output is limited to the structured result; the writers validate every field.
- Tokens stay encrypted with the existing helpers. Mail and documents stay in AR's Supabase project under RLS. Model calls go through the paid Anthropic API.
- CASL: drafts are replies to people who wrote to Andrew or existing relationships; Flight Control consent rules still apply to any outreach drafts.
- Cost: at Andrew's volume (tens of emails a day), model cost should be a few dollars a month; the builder measures it in `ai_runs` and reports it after the first week.

## Acceptance test (Andrew's request)

Andrew's most recent closed sale (a listing-side sale that closed in March 2026, already a closed transaction in AR) is the test. A one-time backfill runs the assistant over that deal's emails from February to April 2026 and must:

- file every deal document that arrived as an attachment into the right folder of that transaction (offers and the revised offer, the listing agreement, the Agreement of Purchase and Sale, the dual agency agreement, the sales record sheet, the items-staying list, deposit records), stored once each;
- show the checklist with what's present and what's missing (Andrew says he holds the FINTRAC record, Working with a REALTOR form and deposit cheque copy, which may only be on his laptop);
- log the e-signature notices that had only links;
- apply the discrepancy rule: a fact that conflicts with AR's record (for example the closing date in AR versus the lawyer's closing confirmation) is changed only if an email explains the change, otherwise raised for Andrew to investigate;
- create "People I work with" profiles for the co-op agent, the seller's lawyer and the brokerage admin, linked to the deal;
- write nothing to any other deal or contact by mistake, and show every change in AI activity with undo.

The backfill is limited to: filing documents, logging signing events, creating "People I work with" profiles and deal links, and raising discrepancies. It must not create client contacts, timeline entries, client-memory notes, tasks, expenses, reply drafts or calendar alerts from old mail (Claude's call). It runs after the email-understanding step exists (build order below).

The deal's identifiers and the email list are in a local test note kept out of git (client data).

## Build order

1. Connection and a test calendar alert on his iPhone.
2. Deal documents (storage, table, checklist, deal page, manual upload) and "People I work with" profiles.
3. Mail intake and email understanding (section 3), with writes switched off: results are recorded for review only.
4. Backfill tool and the acceptance test on the March 2026 sale.
5. Writes switched on for new mail (section 4), including business-or-personal receipts.
6. Drafts, alerts, discrepancy alerts and unanswered-email detection.
7. Morning list.

Each step ships as its own pull request to main.

## Left to the builder

Table and column names; queue mechanism (table plus cron, or Supabase queue); model per step; webhook and subscription details; the exact skip rules for automated mail; how the deal page lays out folders (within the screen-layout project's later direction); test fixtures (made-up data only).
