# Emailed receipts: every business receipt filed in Agent Runway

## Why
Andrew (2026-12-11): "I still need the receipt pulled automatically from my email and saved in the receipts section. I want receipt files saved in Agent Runway so I don't have to keep all my emails or create a folder on my computer. This way, I'll be able to organize them so much better and compute all my tax requirements right when needed." Asked to choose for recurring bills: "obviously pick the most efficient and fool-proof way."

## Today
- A business expense made from email (automatic, or after his "Business") stores the email's PDF or image attachment as `receipt_expenses.receipt_path`.
- A receipt written in the email body (no attachment, e.g. Intuit QuickBooks) gets no file.
- A bill matching an active recurring expense is held as a "Business or personal?" question. "Business" leads to "may already be in Agent Runway… Add it anyway?", where the only honest answer double counts. So no file is kept, and he is asked every month.

## Goals
1. Every business receipt that arrives by email has its file in Agent Runway: the attachment, or a PDF of the email when there is none.
2. A bill already counted by a recurring expense is filed, never counted again, and asks nothing when the match is certain.
3. The recurring entry keeps counting the month whether or not the email arrives (Andrew's pick: option 1, "fool-proof").

## Non-goals
- No change to any expense total, T2125 line, GST34 figure or ITC. Filed receipts are proof, not expenses.
- Personal receipts are never stored.
- No backfill of mail from before Outlook was connected.

## Approaches
1. **Chosen: keep recurring entries; file the emailed bill beside them** in a new `filed_receipts` table that no total reads. This can't miss a month and can't double count.
2. Let emailed bills replace the recurring entry. This is more exact when a price changes, but a missing email drops a month (rejected: not fool-proof).
3. Mark the bill as a `receipt_expenses` row flagged "don't count". Rejected: every total, export and the GST34 read that table, and one missed filter double counts.

## Design
- **Migration `filed_receipts`:** id, user_id, mail_message_id (unique), mail_receipt_id, vendor, receipt_date, total, hst, file_path, recurring_expense_id (plain uuid), created_at. RLS: the owner reads; the service role writes.
- **The receipt file** (`lib/mail/receipt-file.ts`): the email's PDF or image attachment as today. Otherwise a PDF rendered with @react-pdf from the stored email: who it is from, the date received, the subject and the full text. It is stored in the `receipts` bucket.
- **Expenses made from email** use that file, so a receipt in the email body now gets a PDF too.
- **Certain recurring match:** an inbox bill that is not about a deal, in CAD, whose total equals one active recurring expense (within 1 cent) and whose vendor shares a distinctive word with that expense's name. It is settled business / already counted: the file goes into `filed_receipts` with that recurring expense, there is no expense, and no question. Everything else keeps asking.
- **Answering a question:** a new answer, "Already counted", files the receipt with no expense. It is offered on the "may already be in Agent Runway" prompt (web and phone) alongside Add anyway and Cancel. "Always for this vendor" still saves a business vendor rule.
- **Catch-up:** the 5-minute run files business receipts that are already settled but have no file (up to 5 a run). This covers the Intuit receipt Andrew answered by hand on 2026-12-11, and expenses made before this change from receipts with no attachment.
- **Showing them:** the Expenses page's Receipts tab gets a section "Bills counted in your recurring expenses", listing each filed bill with its vendor, date, amount, the recurring expense it belongs to and a View link. The phone's Expenses view shows the same list, read only. Totals don't change.
- **Morning list line:** "Receipt from Intuit $X filed: already counted in your recurring expenses".

## Left to the builder
Exact PDF layout, the list of generic words left out of name matching, and file-name details.
