# Duet can do anything in Agent Runway (design)

Date: 2026-12-11. Approved by Andrew in chat ("Yes, build it").

## Intent

Andrew runs his business by talking to Claude Duet. Duet reaches Agent Runway
through the MCP connector (Supabase Edge Function `mcp-server`, 41 tools).
Flight Crew, the in-app assistant, can do about 100 things; neither can work the
email assistant (morning list, its questions, filed receipts). Andrew wants Duet
able to do anything he could do in the app.

## Goals

- Every Flight Crew action is available to Duet, from the same code, so a new
  Flight Crew action reaches Duet with no extra work.
- New email-assistant actions, for Duet and for Flight Crew: read the morning
  list, answer its receipt questions (business, personal, already counted),
  answer "let this person update closing dates?", dismiss a note, mark the list
  done, list filed receipts.
- Every change shows on AI activity "from the connector", with Undo where the
  app offers it.
- The connector address does not change (no reconnect in Claude).

## Non-goals and anti-goals

- No sending email, ever. Drafts only (binding rule). No tool sends.
- No tax advice: tool outputs keep the existing information-not-advice copy.
- CASL rules stay as the tools already enforce them.
- No second copy of Flight Crew's tools in Deno (they would drift).

## Approaches

1. **Bridge (chosen).** The connector keeps its 41 tools and passes every other
   tool call to a new web route that runs Flight Crew's own tool code with the
   user's sign-in. One source of truth; same URL; the web side already has the
   change ledger.
2. Move the whole connector to a Next.js route. One server, but the 41 Deno
   tools would need porting and Andrew would reconnect in Claude.
3. Port the ~60 missing tools to Deno. Two copies that drift; slowest.

## Design

**Web route `POST /api/connector/tools`** (Node runtime, `maxDuration` 60).
- Sign-in: bearer token only, resolved with `getRequestUser` (the same Supabase
  token Claude got through OAuth). Pro check as the approve route does.
  Rate limit 120 calls a minute.
- Body `{ action: "list" }` returns the bridged tools: name, description, JSON
  Schema (from the zod schema via `asSchema`), `readOnly`, `destructive`.
- Body `{ action: "call", name, arguments }` validates the arguments against the
  tool's zod schema (refuses with the problems listed), runs the tool inside
  `withWriteLedger(..., { source: "mcp" })` on a client whose fetch is
  `ledgerFetch`, and returns `{ text, isError }`.
- The bridged set = `createAgentTools` + the new assistant tools, minus the tools
  the connector already has natively (`BRIDGE_EXCLUDED`: logMileage,
  startLogbookPeriod, recordOdometerReading, logbookStatus, recordConsent,
  withdrawConsent, listConsentLapsing, skip/snooze/stopSuggestingClient,
  captureNote, getAIActivity, getNextUp, and the five statement-import tools).
- `undoAIChange`: the route builds the undo card first (`undoApprovalCard`, the
  same check the in-app approval uses) and runs with its fingerprint; the answer
  says what was put back.
- Hints: `destructive` for names starting delete/remove/archive/withdraw/undo and
  for `NEEDS_APPROVAL_TOOLS`; `readOnly` for search/get/list/explain and other
  tools that only read. Claude asks Andrew before a write tool unless he allowed
  it always.

**Connector (`mcp-server`).**
- `tools/list`: its own tools plus the bridged list, fetched from the web route
  with the caller's token and cached in the isolate for 5 minutes. If the web
  route is down, its own 41 still list.
- `tools/call` for a bridged name: POST to the web route with the caller's
  token, 55 s timeout; the text comes back as MCP content (`isError` kept).
- Writes made through the bridge are recorded by the web side (the connector's
  own ledger sees no writes for these calls).

**Email-assistant tools (`lib/ai/assistant-tools.ts`)**, built on the functions
the morning-list routes already use, on the admin client scoped by user id:
`getMorningList`, `answerReceiptQuestion`, `answerContactTrust`,
`dismissAssistantNote`, `markMorningListDone`, `getFiledReceipts` (the filed
receipts loader moves out of its route into `lib/receipts` so both use it).
Flight Crew gets them too: the morning list for every persona; receipts with
Navigator; contact trust with Dispatcher; dismiss and done with Captain.
Labels go in `TOOL_LABELS`.

## Left to the builder

Exact JSON-Schema conversion details, error wording, cache shape, test layout.
