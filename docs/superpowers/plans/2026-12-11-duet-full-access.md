# Duet Full Access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every Flight Crew action plus new email-assistant actions reach Claude Duet through the existing connector URL.

**Architecture:** A web route runs Flight Crew's tools for a bearer-signed-in user (validated args, change ledger source "mcp"). The Deno connector lists those tools beside its own and forwards their calls to the route.

**Tech Stack:** Next.js 16 route handlers, AI SDK 6 (`asSchema`), zod 4, Supabase, Deno Edge Function, vitest.

**Spec:** docs/superpowers/specs/2026-12-11-duet-full-access-design.md

## Global Constraints

- No tool sends email; drafts only.
- Connector URL unchanged; its 41 native tools keep working if the web route fails.
- Bridged writes recorded with `source: "mcp"` via `withWriteLedger` + `ledgerFetch`.
- `BRIDGE_EXCLUDED` = logMileage, startLogbookPeriod, recordOdometerReading, logbookStatus, recordConsent, withdrawConsent, listConsentLapsing, skipSuggestedClient, snoozeSuggestedClient, stopSuggestingClient, captureNote, getAIActivity, getNextUp, listImportReviewLines, draftLineCategories, explainImportLine, matchReceiptToLine, confirmImportLines.
- Route: rate limit 120/min, `maxDuration` 60; connector forward timeout 55 s; tool-list cache 5 min.
- Human-facing copy: no em dashes; pipeline rows are "potential deals".

## Review Focus

1. Arguments that fail the tool's schema: refused with the problems named, tool never runs.
2. A tool that throws: `isError` text, no internals leaked, the connector answers normally.
3. Web route down or slow during `tools/list`: the 41 native tools still list.
4. `undoAIChange` from Duet: runs only after the same undo-card check as the in-app approval.
5. A request with no or a bad token to the route: 401, nothing runs.

---

### Task 1: Email-assistant tools

**Files:**
- Create: `apps/web/lib/ai/assistant-tools.ts`, `apps/web/lib/receipts/load-filed-receipts.ts`
- Modify: `apps/web/app/api/receipts/filed/route.ts` (use the loader), `apps/web/lib/ai/tools.ts` (spread into `createAgentTools`; persona lists), `packages/core/lib/ai-activity.ts` (labels)
- Test: `apps/web/lib/ai/__tests__/assistant-tools.test.ts`

**Interfaces:**
- Produces: `createAssistantTools(userId: string, deps?: AssistantToolDeps): ToolSet` with tools `getMorningList`, `answerReceiptQuestion {receiptId, decision, always?, categoryKey?, confirm?}`, `answerContactTrust {contactId, trust}`, `dismissAssistantNote {flagId}`, `markMorningListDone {}`, `getFiledReceipts {year?}`. `loadFiledReceipts(supabase, userId, year): Promise<FiledReceiptView[] | null>`.

- [ ] Tests: each tool calls its underlying function with the user id from the factory (never from args); `answerReceiptQuestion` returns the "needs confirm" reason as text when the function says so; labels exist for all six.
- [ ] Implement on the functions the routes use (`buildMorningList`, `answerReceipt` with the route's deps, `answerContactTrust`, `dismissFlagForUser`, the done update, the loader).
- [ ] Persona lists: `getMorningList` all three; `answerReceiptQuestion`, `getFiledReceipts` Navigator; `answerContactTrust` Dispatcher; `dismissAssistantNote`, `markMorningListDone` Captain.
- [ ] Run web tests + tsc; commit.

### Task 2: Bridge module and web route

**Files:**
- Create: `apps/web/lib/connector/bridge.ts`, `apps/web/app/api/connector/tools/route.ts`
- Test: `apps/web/lib/connector/__tests__/bridge.test.ts`

**Interfaces:**
- Produces: `BRIDGE_EXCLUDED: ReadonlySet<string>`; `bridgeToolSet(supabase, userId): ToolSet`; `listBridgeTools(tools: ToolSet): BridgeToolInfo[]` where `BridgeToolInfo = {name, description, inputSchema, readOnly, destructive}`; `runBridgeTool(tools, name, args, opts): Promise<{text: string; isError: boolean}>`. Route body `{action:"list"} | {action:"call", name, arguments}`.

- [ ] Tests: list excludes every `BRIDGE_EXCLUDED` name and includes e.g. `createClient`, `recordTransaction`, `getMorningList`; schemas are JSON objects of type "object"; `deleteTransaction` destructive, `searchClients` readOnly; bad args → isError with field names, execute not called; unknown name → isError; thrown error → generic isError text; object results stringified as JSON; `undoAIChange` runs with the card's fingerprint arg.
- [ ] Implement; route uses `getRequestUser(req, { fetch: ledgerFetch })`, `requirePro`, `checkRateLimit(userId, "connector_tool", 120, 60)`, wraps with `withWriteLedger({ userId, source: "mcp" })`.
- [ ] Run tests + tsc; commit.

### Task 3: Connector forwards

**Files:**
- Create: `apps/web/supabase/functions/mcp-server/bridge-client.ts`
- Modify: `apps/web/supabase/functions/mcp-server/index.ts`
- Test: `apps/web/lib/mcp-server/__tests__/bridge-client.test.ts`

**Interfaces:**
- Produces: `bridgedTools(token, opts): Promise<ProtocolTool[]>` (cached 5 min per token-user; empty on failure) whose handlers POST `call` to `${appUrl()}/api/connector/tools`.

- [ ] Tests: list failure → `[]`; a native name never shadowed; call forwards name + args + bearer; non-200 or timeout → isError text; MCP annotations from readOnly/destructive.
- [ ] Wire into `index.ts`: registry = native + bridged (native wins on name clash).
- [ ] Run tests + tsc + node smoke import; commit.

### Task 4: Ship

- [ ] Full suites (web, core, mobile) + tsc; Fable review (medium); fix; PR; auto-merge; redeploy `mcp-server`; live check through the connector (a read, then a fake write undone).
