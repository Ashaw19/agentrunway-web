# Email assistant part 4: reading deal documents, conditions drive the checklist

Approved by Andrew 2026-12-10 ("Yes, build it"). Builds on parts 1 to 3
(`2026-12-10-email-assistant-design.md`, part 3 deal backfill).

## Why

Andrew is the only user. He wants Agent Runway to take work off his plate.
Today deal documents are typed from their file names only, so five of the
Wasson Court files landed as "Other", and the checklist is a fixed New
Brunswick list where inspection, financing and insurance are always shown as
optional whatever the deal says. Andrew's rule: the Agreement of Purchase and
Sale (APS) should say which condition documents are required, and each
condition needs a Fulfillment or Waiver. Listing documents stay as they are.

## Goals

1. Every deal document is read once by the model (PDF and images; the model
   reads scanned PDFs too). The read gives a document type, a one-line
   summary and the document's own date.
2. When the document is an APS or an amendment, its conditions are pulled out:
   kind, a short label, who it benefits, the deadline (date, and the wording),
   and the clause text as proof.
3. The deal's checklist follows the conditions. Once a deal has an APS read,
   the Conditions folder shows, per condition, its supporting document (when
   the kind has one) and its own Fulfillment/Waiver line, with the deadline.
   Condition documents not in the APS drop off. Before an APS is read, the
   Conditions folder is the fixed list, as today.
4. A Fulfillment or Waiver document that is read marks the conditions it names
   as fulfilled or waived, and links itself as the proof.
5. Andrew's phone gets an Outlook alert at 9:00 Atlantic the day before a
   condition's deadline while the condition is still open.
6. An amendment that changes a condition's deadline updates the condition and
   raises a "Needs your eye" flag saying what changed and which document said so.

## Non-goals

- No change to the deal's own price, closing date or other fields (that is a
  later part with the "explained change" rule).
- No reading of Word documents or HEIC images (marked "skipped").
- No sending of anything. Alerts are calendar events, as in part 1.
- No reZEN sync.

## Anti-goals

- A wrong retype of a document Andrew typed himself. A type Andrew chose is
  never changed by the reader.
- A condition invented by the model. Each condition must carry its clause
  text; one without it is dropped.
- Alert noise: one alert per condition, never for a past deadline, never
  when the condition is already fulfilled or waived.

## Approach (decided)

Considered:
- (A) Extract text with pdfjs on the server, then send text to the model.
  Fails on scanned PDFs (many NB forms are signed scans) and needs a text
  pipeline.
- (B) Send the file itself to Claude (PDF document input and image input)
  through the AI SDK, one call per document, structured output. **Chosen**:
  handles scans, signatures and checkboxes, no new service or account.
- (C) OCR service. New account, rejected (no new accounts rule).

The read runs as a queue: each deal document row has a read status
(`pending` on insert, so all existing rows, Wasson's included, are read once
the code ships). The 5-minute mail-sync cron reads up to a few pending
documents per run after the mail work, inside its time budget, with a daily
cap. Same model and settings as mail understanding (`models.mailUnderstand`,
Sonnet 5.5, `MAIL_STRUCTURED_OUTPUT`, no temperature, no tools).

## Data

- `deal_documents` gains: `read_status` (pending, read, failed, skipped;
  default pending), `read_attempts`, `read_at`, `summary`, `doc_date`,
  `doc_type_source` (`user` or `assistant`; manual uploads with a chosen type
  and every retype from the sheet set `user`).
- New `deal_conditions`: one row per condition on a deal file, written by the
  server only; the agent reads them. Fields: kind, label, benefits, deadline,
  deadline_text, clause_quote, status (open, fulfilled, waived), the APS or
  amendment document it came from, the document that satisfied it, when the
  alert was sent. Unique per deal file and kind plus label.
- `assistant_flags.kind` gains `document_change`.

Condition kinds and their supporting document: inspection (home inspection
report), financing (mortgage commitment), insurance (insurance binder),
appraisal (appraisal), water (water potability test), septic (septic
inspection), wett (WETT inspection), radon (radon test), condo_documents
(estoppel certificate), survey (survey), lawyer_review, sale_of_buyer_property,
other (no supporting document).

## Builder's calls

- Prompt wording, the schema shape, queue batch size (3 per run) and daily
  cap (60 reads per user per Atlantic day), attempts limit (3).
- Quote checking: the PDF's text is not available to check the clause quote
  against, so a condition needs a non-empty clause quote and a valid ISO date
  (or null deadline); dates outside 2000 to 2100 are dropped.
- The writes go to the AI activity ledger like part 3 (document retypes as
  `update` rows, conditions as `insert`/`update`, flags as `insert`).
