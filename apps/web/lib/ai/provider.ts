/**
 * Centralized AI Provider Configuration
 *
 * Routes all LLM requests to Anthropic (Claude) directly, with Groq as the
 * fallback when a Claude call fails (a different company, so an Anthropic
 * outage does not take both down). Every model is wrapped in the AI run ledger
 * middleware (lib/ai/run-ledger.ts): each call is logged to `ai_runs` with
 * its feature, tokens, estimated cost, latency and outcome, and never its
 * prompt or completion.
 *
 * Until 2026-10-18 calls went through the Helicone proxy
 * (anthropic.helicone.ai) whenever HELICONE_API_KEY was set. Helicone is in
 * maintenance mode, and the proxy made it a single point of failure for
 * Flight Crew, the drafters and receipt OCR, so it was removed; the ledger
 * replaces its cost tracking with data Agent Runway owns.
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { createGroq } from "@ai-sdk/groq";
import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import { AI_LEDGER_HEADERS, createAIRunLedgerMiddleware, type ModelPrice } from "./run-ledger";

// ── Anthropic (Primary) ────────────────────────────────────────────────────
// Straight to Anthropic, pinned: @ai-sdk/anthropic otherwise reads
// ANTHROPIC_BASE_URL from the environment, so a proxy (or a developer
// shell's own setting) could reroute every call without a code change.
export const ANTHROPIC_API_BASE_URL = "https://api.anthropic.com/v1";

const anthropic = createAnthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  baseURL: ANTHROPIC_API_BASE_URL,
});

// ── Anthropic (Opus with Task Budgets) ─────────────────────────────────────
// Task Budgets (public beta, header: `task-budgets-2026-03-13`) let us set a
// soft token ceiling for an entire agentic turn. Claude self-regulates as
// the budget depletes (wraps up gracefully rather than hard-cutting).
//
// HISTORY / STATUS (2026-06-26): the Vercel AI SDK's Anthropic provider at
// 3.0.66 did NOT expose `output_config` in its providerOptions schema — unknown
// fields were stripped by zod before serialization — which is WHY the task
// budget is injected via this `fetch` passthrough rather than providerOptions.
//
// As of `@ai-sdk/anthropic` 3.0.74 the SDK now natively serializes BOTH
// `providerOptions.anthropic.effort` → `output_config.effort` (auto-adds the
// `effort-2025-11-24` beta) AND `providerOptions.anthropic.taskBudget` →
// `output_config.task_budget` (auto-adds `task-budgets-2026-03-13`). So this
// fetch hack is no longer strictly required for task_budget — a follow-up
// could migrate it to providerOptions and delete this passthrough. It is left
// in place for now because (a) it is battle-tested and regression-covered
// (see provider.test.ts), and (b) migrating it is a separate refactor with its
// own risk surface. The two paths COMPOSE safely: the SDK serializes
// `output_config.effort` before this hook runs, and the hook spreads the
// existing `output_config` before adding `task_budget` (verified by the
// "preserves an existing output_config.effort" test). This hooks at the HTTP
// layer and leaves all other provider behaviour (cache_control, call
// headers, standard streaming) untouched.
//
// Pairing constraint (from Anthropic docs): task_budget is ADVISORY, not a
// hard cap. It must be paired with `max_tokens` as the absolute ceiling —
// we leave `maxOutputTokens` in the streamText call as-is. Also: we do NOT
// set `task_budget.remaining` on follow-up requests; the server tracks
// countdown, and setting it manually invalidates the prompt cache prefix.
//
// Budget sizing: 40,000 tokens is a generous starting point for a complex
// Opus conversation (tax/forecast/scenario modeling). Tune after observing
// p99 usage in the AI run ledger (ai_runs). Opus-only — Haiku and Sonnet
// calls do not get a budget because (a) they're cheap, (b) the routing already caps complexity,
// (c) the bookkeeping overhead of task budgets isn't worth it at those tiers.
const OPUS_TASK_BUDGET_TOKENS = 40000;
const TASK_BUDGETS_BETA = "task-budgets-2026-03-13";

// ── Mid-conversation tax-safety system message (Opus 4.8 only) ──────────────
// Opus 4.8 supports a `role: "system"` message appended to the `messages`
// array (a mid-conversation system message — no beta header required). The
// Vercel AI SDK CANNOT carry this: `convertToAnthropicMessagesPrompt` throws
// `UnsupportedFunctionalityError` on a second system message separated by
// user/assistant turns. So we inject it at the fetch layer, the same place
// the task budget is injected.
//
// WHY: keeps the tax-information-not-advice constraint always in scope on the
// Navigator boundary (and on tax-drift turns for any persona) WITHOUT bloating
// the cached static system prefix. The static `system` field stays byte-
// identical, so the prompt-cache prefix is never invalidated — we only append
// an uncached trailing message.
//
// SCOPE: Opus 4.8 ONLY. Sonnet/Haiku 400 with "role 'system' is not supported
// on this model" if a system message appears in `messages`. The fetch is only
// attached to the Opus provider, AND we re-check the model id, AND the route
// only sets the trigger header on the relevant turns.
//
// TRIGGER: the chat route sets the `X-AR-Tax-Safety-Inject` header (see
// TAX_SAFETY_INJECT_HEADER) when the turn is Navigator-relevant or tax-topic-
// relevant. We do NOT inject on every Opus turn — that would add cache churn
// and tokens to forecast/scenario turns that aren't tax. Only header-flagged
// turns get the message.
//
// PHRASING: stated as operating CONTEXT, not an override COMMAND. No
// "ignore the user" / "regardless of what was asked" / "disregard prior
// instructions" language — 4.8 is trained to resist instructions that work
// against the user, and that protection applies to the system role too. We
// state the constraint as the product's standing operating context.
const TAX_SAFETY_INJECT_HEADER = "x-ar-tax-safety-inject";

const TAX_SAFETY_SYSTEM_MESSAGE =
  "Operating context for this product's tax-related content: tax output here is " +
  "information, not advice. It surfaces published CRA rules and engine-computed " +
  "estimates so the user can have a better-informed conversation with their own " +
  "accountant. Stay in indicative, descriptive language — words like indicates, " +
  "estimates, may, could, based on. Keep tax framing descriptive rather than " +
  "prescriptive or directive: describe what the rules and the engine output " +
  "indicate, not what the user is being told to do about it. " +
  "Name gray areas and defer them to the user's accountant rather than interpreting " +
  "them. Every substantive tax response carries the estimate-and-verify disclaimer. " +
  "If the conversation drifts into tax territory and the Navigator persona handles " +
  "finance and tax, the natural move is to let Navigator speak to it. This context " +
  "complements the system instructions; it does not override the user's actual question.";

const opusWithTaskBudgetFetch: typeof fetch = async (input, init) => {
  // Only patch POSTs to /v1/messages with JSON bodies (the Anthropic Messages
  // API). Everything else passes through untouched.
  if (init?.method !== "POST" || typeof init.body !== "string") {
    return fetch(input, init);
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(init.body) as Record<string, unknown>;
  } catch {
    // Non-JSON body — passthrough.
    return fetch(input, init);
  }

  // Scope to Opus-only. The provider instance this fetch is attached to only
  // serves Opus, but belt-and-suspenders: check the model id too.
  const model = typeof body.model === "string" ? body.model : "";
  if (!model.startsWith("claude-opus")) {
    return fetch(input, init);
  }

  // Inject output_config.task_budget per Anthropic's public-beta shape:
  //   output_config: { task_budget: { type: "tokens", total: N } }
  // (docs.anthropic.com "Building with extended thinking" + task-budgets-2026-03-13
  // release notes). Earlier implementation used `{ tokens: N }` which Anthropic
  // 400s — the request never produced any stream chunks, so the chat API
  // surfaced the generic "Something went wrong with the AI" fallback on every
  // complex-tier (Opus) request. Do NOT set `remaining` — the server tracks
  // countdown across multi-step agentic loops; setting it manually invalidates
  // the prompt cache prefix.
  const existingOutputConfig =
    (body.output_config as Record<string, unknown> | undefined) ?? {};
  body.output_config = {
    ...existingOutputConfig,
    task_budget: {
      type: "tokens",
      total: OPUS_TASK_BUDGET_TOKENS,
    },
  };

  // Ensure the beta header is present. The SDK should already be setting it
  // via `anthropicBeta` in providerOptions, but merging here guarantees it
  // even if a caller forgets.
  const mergedHeaders = new Headers(init.headers);
  const existingBeta = mergedHeaders.get("anthropic-beta");
  if (existingBeta) {
    if (!existingBeta.includes(TASK_BUDGETS_BETA)) {
      mergedHeaders.set("anthropic-beta", `${existingBeta},${TASK_BUDGETS_BETA}`);
    }
  } else {
    mergedHeaders.set("anthropic-beta", TASK_BUDGETS_BETA);
  }

  // ── Mid-conversation tax-safety system message ────────────────────────────
  // Only when the route flags the turn as Navigator/tax-relevant. Appended to
  // the TAIL of body.messages so:
  //   - the cached `body.system` prefix is untouched (no cache invalidation);
  //   - all pre-existing messages are untouched (we only push one element);
  //   - placement satisfies Anthropic's rules — it follows the last user/
  //     assistant turn, is never messages[0], and is the final element.
  // The trigger header is dropped from the forwarded request (it's an internal
  // signal, not an Anthropic API field). Idempotent: if the tail is already
  // this exact system message, we don't append a second one.
  const shouldInjectTaxSafety =
    mergedHeaders.get(TAX_SAFETY_INJECT_HEADER) === "1";
  mergedHeaders.delete(TAX_SAFETY_INJECT_HEADER);

  if (shouldInjectTaxSafety && Array.isArray(body.messages)) {
    const messages = body.messages as Array<{ role?: unknown; content?: unknown }>;
    const last = messages[messages.length - 1];
    const lastRole = last && typeof last.role === "string" ? last.role : undefined;

    // Defensive placement guard: only inject when there is a preceding turn to
    // follow (so the system message is never messages[0]) and that turn is a
    // user or assistant turn (Anthropic requires the mid-conv system message to
    // follow a user/assistant-with-tool turn). The chat route always ends with
    // the latest user message, so this holds in the normal flow — including the
    // very first user turn (messages === [{ user }] → append → [{ user }, { system }]).
    const placementOk =
      messages.length > 0 && (lastRole === "user" || lastRole === "assistant");

    // Idempotency: do not double-inject if a prior pass already appended it.
    const alreadyInjected =
      lastRole === "system" &&
      typeof last?.content === "string" &&
      last.content === TAX_SAFETY_SYSTEM_MESSAGE;

    if (placementOk && !alreadyInjected) {
      messages.push({
        role: "system",
        content: TAX_SAFETY_SYSTEM_MESSAGE,
      });
    }
  }

  return fetch(input, {
    ...init,
    headers: mergedHeaders,
    body: JSON.stringify(body),
  });
};

const anthropicOpus = createAnthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  baseURL: ANTHROPIC_API_BASE_URL,
  fetch: opusWithTaskBudgetFetch,
});

// ── Groq (Fallback) ────────────────────────────────────────────────────────
const groq = createGroq({
  apiKey: process.env.GROQ_API_KEY,
});

/**
 * The fallback model on Groq. Llama 3.3 70B (llama-3.3-70b-versatile) was
 * shut down for developer-tier keys on 2026-08-16; Groq names GPT OSS 120B
 * as its replacement (console.groq.com/docs/deprecations, read 2026-12-11).
 * Production on Groq's models page, with tool use and JSON schema mode.
 */
export const FALLBACK_MODEL_ID = "openai/gpt-oss-120b";

/** Output tokens added for the fallback's reasoning, which counts against the cap. */
export const FALLBACK_REASONING_HEADROOM = 1024;

/**
 * GPT OSS 120B is a reasoning model: its thinking counts against the output
 * cap, so a short draft's cap (200 tokens) could be spent before any text.
 * Low reasoning effort, and the caller's cap raised by a fixed headroom.
 */
export const fallbackReasoningMiddleware: LanguageModelMiddleware = {
  specificationVersion: "v3",
  transformParams: async ({ params }) => ({
    ...params,
    ...(typeof params.maxOutputTokens === "number"
      ? { maxOutputTokens: params.maxOutputTokens + FALLBACK_REASONING_HEADROOM }
      : {}),
    providerOptions: {
      ...params.providerOptions,
      groq: { reasoningEffort: "low", ...(params.providerOptions?.groq ?? {}) },
    },
  }),
};

// ── Model prices ────────────────────────────────────────────────────────────
// List prices in US dollars per million tokens, used for the ledger's
// estimated cost (cache reads and writes priced from the input rate in
// run-ledger.ts). An estimate, not the invoice. A model missing here is
// logged with no cost; ai-run-ledger.test.ts checks every pinned model has one.
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-haiku-4-5-20251001": { input: 1, output: 5 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-opus-5-5": { input: 4, output: 20 },
  // Groq's models page, read 2026-12-11.
  "openai/gpt-oss-120b": { input: 0.33, output: 0.71 },
};

const ledger = createAIRunLedgerMiddleware(MODEL_PRICES);
/** A model with every call logged to the AI run ledger. */
const logged = (model: Parameters<typeof wrapLanguageModel>[0]["model"]) =>
  wrapLanguageModel({ model, middleware: ledger });

/**
 * Anthropic settings a model uses unless the caller sets its own: merged
 * under `providerOptions.anthropic`, the caller's keys winning.
 */
export function anthropicDefaults(defaults: Record<string, unknown>): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    transformParams: async ({ params }) => ({
      ...params,
      providerOptions: {
        ...params.providerOptions,
        anthropic: { ...defaults, ...((params.providerOptions?.anthropic as Record<string, unknown> | undefined) ?? {}) },
      } as typeof params.providerOptions,
    }),
  };
}

/**
 * Thinking off where a 5.5 model allows it, as the 4.x models ran: Haiku 5.5
 * takes `disabled` (at effort high or below); Sonnet 5.5 doesn't, and
 * @ai-sdk/anthropic sends its lowest setting, `between_tools`, instead (no
 * thinking up front). Keeps short output caps (a 256-token classification,
 * a 200-token draft) from being spent on thinking.
 */
export const THINKING_OFF = { thinking: { type: "disabled" } } as const;

/**
 * When a 5.5 model declines a request (stop reason `refusal`), the API
 * retries it on a fallback model picked by the refusal's category
 * (`server-side-fallback-2026-07-01`; the provider adds the beta header).
 * Haiku 5.5 has no server-side fallback.
 */
export const REFUSAL_FALLBACK = { fallbacks: "default" } as const;

// ── Model References ────────────────────────────────────────────────────────
// 3-tier routing: fast (cheap/simple) → default (standard) → complex (expensive/deep)
// 2026-12-13: moved from Haiku 4.5 / Sonnet 4.6 / Opus 4.8 to the 5.5 models.
// The provider (@ai-sdk/anthropic 4) knows them: it leaves out temperature
// and top_p (5.5 models refuse them), and uses native structured output
// instead of a forced tool call (refused by Sonnet and Opus 5.5).
export const models = {
  /** Haiku 5.5 — $0.10/$0.50 per MTok (up to 100K input). Lookups, classifications, OCR extraction. Thinking off. */
  fast: logged(wrapLanguageModel({ model: anthropic("claude-haiku-5-5"), middleware: anthropicDefaults(THINKING_OFF) })),

  /** Sonnet 5.5 — $2/$10 per MTok. Conversations, analysis, drafts, CRM lookups. Thinking off (between_tools). */
  default: logged(
    wrapLanguageModel({ model: anthropic("claude-sonnet-5-5"), middleware: anthropicDefaults({ ...THINKING_OFF, ...REFUSAL_FALLBACK }) }),
  ),

  /**
   * Opus 5.5 — $4/$20 per MTok. Forecasting, scenario modeling, complex advisory.
   *
   * Always thinks (adaptive; it can't be turned off): effort is the control,
   * per persona from the chat route (router.ts), API default `medium`. Its
   * thinking counts against the output cap, so the chat route gives this
   * tier room (16K).
   *
   * Uses the Opus-specific provider instance that injects an output_config
   * task budget (40K tokens) via fetch passthrough. See the
   * `opusWithTaskBudgetFetch` definition above.
   */
  complex: logged(wrapLanguageModel({ model: anthropicOpus("claude-opus-5-5"), middleware: anthropicDefaults(REFUSAL_FALLBACK) })),

  /**
   * Sonnet 5.5 — $2/$10 per MTok. Mail understanding (lib/mail/understanding.ts):
   * reads one email and returns a Zod-validated object; no tools. Adaptive
   * thinking (unchanged since it moved to 5.5).
   */
  mailUnderstand: logged(wrapLanguageModel({ model: anthropic("claude-sonnet-5-5"), middleware: anthropicDefaults(REFUSAL_FALLBACK) })),

  /** Groq GPT OSS 120B — $0.33/$0.71 per MTok. Used when a Claude call fails. */
  fallback: logged(wrapLanguageModel({ model: groq(FALLBACK_MODEL_ID), middleware: fallbackReasoningMiddleware })),

  /** Groq Whisper — voice transcription (keep on Groq for speed). */
  whisper: groq("whisper-large-v3-turbo"),
} as const;

export type ModelTier = "fast" | "default" | "complex" | "fallback";

/**
 * Who and what a model call is for, for the AI run ledger. Pass to
 * streamText / generateText / generateObject as `headers`. The ledger
 * middleware reads them and takes them off the request, so they never reach
 * Anthropic. `sessionId` groups the calls of one request (a chat turn).
 */
export function aiCallHeaders(opts: {
  userId?: string | null;
  feature: string;
  sessionId?: string;
}): Record<string, string> {
  return {
    ...(opts.userId ? { [AI_LEDGER_HEADERS.userId]: opts.userId } : {}),
    [AI_LEDGER_HEADERS.feature]: opts.feature,
    ...(opts.sessionId ? { [AI_LEDGER_HEADERS.requestId]: opts.sessionId } : {}),
  };
}

/**
 * @deprecated Use aiCallHeaders. Kept so a call site written before the
 * Helicone proxy was removed (2026-10-18) still logs to the ledger.
 */
export const heliconeHeaders = aiCallHeaders;

/**
 * Select a model with Groq fallback.
 * Use this when you want automatic provider failover.
 */
export function getModelWithFallback(tier: ModelTier) {
  return {
    primary: models[tier === "fallback" ? "default" : tier],
    fallback: models.fallback,
  };
}

export {
  anthropic,
  anthropicOpus,
  groq,
  opusWithTaskBudgetFetch,
  OPUS_TASK_BUDGET_TOKENS,
  TAX_SAFETY_INJECT_HEADER,
  TAX_SAFETY_SYSTEM_MESSAGE,
};

/**
 * Anthropic beta header identifier for Task Budgets (public beta).
 * Pass this in `providerOptions.anthropic.anthropicBeta` on streamText/
 * generateText calls that use the Opus (complex) tier so the SDK includes
 * the `anthropic-beta` header. The fetch passthrough above also injects it
 * as a safety net, but setting it at the SDK layer is the correct path.
 */
export const TASK_BUDGETS_BETA_HEADER = "task-budgets-2026-03-13";
