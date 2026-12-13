/**
 * One retry on a different Claude tier when a streamed answer fails before
 * anything reached the user.
 *
 * `streamText` never throws synchronously: a provider 400 or 5xx, or an
 * overloaded error mid-stream, arrives as an `error` chunk in `fullStream`,
 * and a refusal ends the stream with finish reason `content-filter`. So a
 * try/catch around `streamText` never retries anything (the old Groq
 * fallback in the chat route was dead code for this reason). This reads the
 * stream instead: if an `error` chunk, a thrown stream error, or a
 * `content-filter` finish arrives before any output (text or a tool call),
 * it runs the same request once on `RETRY_TIER[tier]` and streams that.
 *
 * Once output has gone out it never retries: the user has already seen part
 * of an answer, or a tool has run (a write would run twice). The fallback is
 * always another Claude model, never Groq (Andrew, 2026-12-13).
 */
import type { TextStreamPart, ToolSet } from "ai";

/** The Claude tiers in lib/ai/provider.ts `models`. */
export type ClaudeTier = "fast" | "default" | "complex";

/**
 * Which tier answers when a tier fails: Opus 5.5 goes to Sonnet 5.5, Sonnet
 * 5.5 to Haiku 5.5, and Haiku 5.5 up to Sonnet 5.5. Always a different model.
 */
export const RETRY_TIER: Readonly<Record<ClaudeTier, ClaudeTier>> = {
  complex: "default",
  default: "fast",
  fast: "default",
};

export type TierRetryReason = "error" | "content-filter";

export interface TierRetryEvent {
  from: ClaudeTier;
  to: ClaudeTier;
  reason: TierRetryReason;
  /** The error chunk's or thrown error, when reason is "error". */
  error?: unknown;
}

/** True once a chunk is something the caller passes on to the user or that ran a tool. */
function isOutput(chunk: { type: string; text?: string }): boolean {
  return (chunk.type === "text-delta" && (chunk.text ?? "").length > 0) || chunk.type === "tool-call";
}

/**
 * Stream `start(tier)`'s full stream, retrying once on `RETRY_TIER[tier]`
 * when it fails or is refused before any output. `start` must build the
 * whole request for the tier it is given (model, output cap, provider
 * options), with the same tools, so behaviour is identical apart from the
 * model. Chunks before the failure (`start`, `start-step`) pass through, so
 * the caller sees the retry's chunks after them. A failed retry's `error`
 * chunk is passed through for the caller's usual error handling.
 */
export async function* fullStreamWithTierRetry<TOOLS extends ToolSet>(opts: {
  tier: ClaudeTier;
  start: (tier: ClaudeTier) => { fullStream: AsyncIterable<TextStreamPart<TOOLS>> };
  onRetry?: (event: TierRetryEvent) => void;
  /** A request already aborted (timeout, client gone) is never retried. */
  abortSignal?: AbortSignal;
}): AsyncGenerator<TextStreamPart<TOOLS>, void, undefined> {
  const { tier, start, onRetry, abortSignal } = opts;
  let output = false;
  let retry: { reason: TierRetryReason; error?: unknown } | null = null;

  try {
    for await (const chunk of start(tier).fullStream) {
      if (!output) {
        if (chunk.type === "error") {
          retry = { reason: "error", error: chunk.error };
          break;
        }
        if (chunk.type === "finish" && chunk.finishReason === "content-filter") {
          retry = { reason: "content-filter" };
          break;
        }
      }
      if (isOutput(chunk as { type: string; text?: string })) output = true;
      yield chunk;
    }
  } catch (err) {
    if (output || abortSignal?.aborted) throw err;
    retry = { reason: "error", error: err };
  }

  if (!retry || abortSignal?.aborted) return;

  const to = RETRY_TIER[tier];
  onRetry?.({ from: tier, to, ...retry });
  yield* start(to).fullStream;
}

/**
 * A plain-text streaming Response of the text deltas, as
 * `result.toTextStreamResponse()` gives, fed from `fullStreamWithTierRetry`.
 * When the answer still fails (or is refused) with no text sent, it sends
 * `failureText` instead of an empty body.
 */
export function tierRetryTextResponse<TOOLS extends ToolSet>(
  chunks: AsyncIterable<TextStreamPart<TOOLS>>,
  opts: {
    failureText: string;
    headers?: Record<string, string>;
    onStreamError?: (error: unknown) => void;
  },
): Response {
  const encoder = new TextEncoder();
  const readable = new ReadableStream<Uint8Array>({
    async start(controller) {
      let sentText = false;
      let failed = false;
      try {
        for await (const chunk of chunks) {
          if (chunk.type === "text-delta" && chunk.text.length > 0) {
            sentText = true;
            controller.enqueue(encoder.encode(chunk.text));
          } else if (chunk.type === "error") {
            failed = true;
            opts.onStreamError?.(chunk.error);
            break;
          } else if (chunk.type === "finish" && chunk.finishReason === "content-filter") {
            failed = true;
          }
        }
      } catch (err) {
        failed = true;
        opts.onStreamError?.(err);
      }
      if (failed && !sentText) controller.enqueue(encoder.encode(opts.failureText));
      controller.close();
    },
  });
  return new Response(readable, {
    headers: { "Content-Type": "text/plain; charset=utf-8", ...(opts.headers ?? {}) },
  });
}
