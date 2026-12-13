/**
 * The one-retry-on-another-Claude-tier stream (lib/ai/claude-tier-retry.ts)
 * used by the chat, captain-intake and director-chat routes.
 *
 * streamText never throws: a provider failure arrives as an `error` chunk
 * and a refusal as a `content-filter` finish. These run real streamText
 * calls against the AI SDK's mock model (no network) to show the retry
 * fires on both before any output, never after output or a tool run, never
 * on an aborted request, and never goes to Groq.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stepCountIs, streamText, tool, type TextStreamPart, type ToolSet } from "ai";
import { MockLanguageModelV3, convertArrayToReadableStream } from "ai/test";
import { z } from "zod";
import {
  RETRY_TIER,
  fullStreamWithTierRetry,
  tierRetryTextResponse,
  type ClaudeTier,
  type TierRetryEvent,
} from "../claude-tier-retry";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

/** One part of a provider stream (LanguageModelV3StreamPart), taken from the mock's own type. */
type StreamPart = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never;

function textStream(text: string, finish: "stop" | "content-filter" = "stop"): StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    ...(text
      ? ([
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: text },
          { type: "text-end", id: "t" },
        ] as StreamPart[])
      : []),
    { type: "finish", finishReason: { unified: finish, raw: finish === "stop" ? "end_turn" : "refusal" }, usage },
  ] as StreamPart[];
}

/** A model whose every stream call returns the given parts (or throws). */
function model(id: string, behaviour: StreamPart[] | Error | ((call: number) => StreamPart[] | Error)) {
  let calls = 0;
  const m = new MockLanguageModelV3({
    provider: "anthropic.messages",
    modelId: id,
    doStream: async () => {
      const b = typeof behaviour === "function" ? behaviour(calls) : behaviour;
      calls++;
      if (b instanceof Error) throw b;
      return { stream: convertArrayToReadableStream<StreamPart>(b) };
    },
  });
  return m;
}

/** Fake `models` tiers for a test: fast/default/complex each its own mock. */
function tiers(over: Partial<Record<ClaudeTier, MockLanguageModelV3>>): Record<ClaudeTier, MockLanguageModelV3> {
  return {
    fast: over.fast ?? model("claude-haiku-5-5", textStream("from haiku")),
    default: over.default ?? model("claude-sonnet-5-5", textStream("from sonnet")),
    complex: over.complex ?? model("claude-opus-5-5", textStream("from opus")),
  };
}

async function collect<T extends ToolSet>(chunks: AsyncIterable<TextStreamPart<T>>) {
  const parts: TextStreamPart<T>[] = [];
  for await (const c of chunks) parts.push(c);
  const text = parts.flatMap((p) => (p.type === "text-delta" ? [p.text] : [])).join("");
  return { parts, text, errors: parts.filter((p) => p.type === "error") };
}

function run(
  tier: ClaudeTier,
  m: Record<ClaudeTier, MockLanguageModelV3>,
  extra: { tools?: ToolSet; abortSignal?: AbortSignal } = {},
) {
  const started: ClaudeTier[] = [];
  const retries: TierRetryEvent[] = [];
  const chunks = fullStreamWithTierRetry({
    tier,
    start: (t) => {
      started.push(t);
      return streamText({
        model: m[t],
        prompt: "hello",
        maxRetries: 0,
        ...(extra.tools ? { tools: extra.tools, stopWhen: stepCountIs(4) } : {}),
        ...(extra.abortSignal ? { abortSignal: extra.abortSignal } : {}),
        onError: () => {}, // keep the SDK's default console logging out of test output
      });
    },
    onRetry: (e) => retries.push(e),
    abortSignal: extra.abortSignal,
  });
  return { chunks, started, retries };
}

describe("RETRY_TIER", () => {
  it("always moves to a different Claude tier, never the Groq fallback", () => {
    expect(RETRY_TIER).toEqual({ complex: "default", default: "fast", fast: "default" });
    for (const [from, to] of Object.entries(RETRY_TIER)) {
      expect(to).not.toBe(from);
      expect(["fast", "default", "complex"]).toContain(to);
    }
  });
});

describe("fullStreamWithTierRetry", () => {
  it("passes a good stream through untouched, with no retry", async () => {
    const r = run("default", tiers({}));
    const out = await collect(r.chunks);
    expect(out.text).toBe("from sonnet");
    expect(r.started).toEqual(["default"]);
    expect(r.retries).toEqual([]);
  });

  it("retries Opus on Sonnet when the request fails (a 400 or 5xx arrives as an error chunk)", async () => {
    const m = tiers({ complex: model("claude-opus-5-5", new Error("overloaded_error 529")) });
    const r = run("complex", m);
    const out = await collect(r.chunks);
    expect(out.text).toBe("from sonnet");
    expect(out.errors).toHaveLength(0);
    expect(r.started).toEqual(["complex", "default"]);
    expect(r.retries).toHaveLength(1);
    expect(r.retries[0]).toMatchObject({ from: "complex", to: "default", reason: "error" });
    expect(String((r.retries[0].error as Error).message)).toContain("529");
  });

  it("retries when the provider sends an error event mid-stream before any text", async () => {
    const m = tiers({
      default: model("claude-sonnet-5-5", [
        { type: "stream-start", warnings: [] },
        { type: "error", error: { type: "overloaded_error" } },
      ] as StreamPart[]),
    });
    const r = run("default", m);
    const out = await collect(r.chunks);
    expect(out.text).toBe("from haiku");
    expect(r.started).toEqual(["default", "fast"]);
    expect(r.retries[0]).toMatchObject({ from: "default", to: "fast", reason: "error" });
  });

  it("retries a refusal (content-filter finish with no text), Haiku going up to Sonnet", async () => {
    const m = tiers({ fast: model("claude-haiku-5-5", textStream("", "content-filter")) });
    const r = run("fast", m);
    const out = await collect(r.chunks);
    expect(out.text).toBe("from sonnet");
    expect(r.retries).toEqual([{ from: "fast", to: "default", reason: "content-filter" }]);
  });

  it("never retries once text was sent: the error reaches the caller as before", async () => {
    const m = tiers({
      default: model("claude-sonnet-5-5", [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "Partial answer" },
        { type: "error", error: { type: "overloaded_error" } },
      ] as StreamPart[]),
    });
    const r = run("default", m);
    const out = await collect(r.chunks);
    expect(out.text).toBe("Partial answer");
    expect(out.errors).toHaveLength(1);
    expect(r.started).toEqual(["default"]);
    expect(r.retries).toEqual([]);
  });

  it("never retries after a tool ran, so a write is not repeated", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const tools = { saveNote: tool({ description: "save", inputSchema: z.object({}), execute }) };
    const m = tiers({
      default: model("claude-sonnet-5-5", (call) =>
        call === 0
          ? ([
              { type: "stream-start", warnings: [] },
              { type: "tool-call", toolCallId: "c1", toolName: "saveNote", input: "{}" },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage },
            ] as StreamPart[])
          : new Error("internal_server_error 500"),
      ),
    });
    const r = run("default", m, { tools });
    const out = await collect(r.chunks);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(out.errors).toHaveLength(1);
    expect(r.started).toEqual(["default"]);
    expect(r.retries).toEqual([]);
  });

  it("retries only once: a failed retry's error passes through", async () => {
    const m = tiers({
      complex: model("claude-opus-5-5", new Error("first failure")),
      default: model("claude-sonnet-5-5", new Error("second failure")),
    });
    const r = run("complex", m);
    const out = await collect(r.chunks);
    expect(r.started).toEqual(["complex", "default"]);
    expect(out.text).toBe("");
    expect(out.errors).toHaveLength(1);
    expect(String((out.errors[0] as { error: Error }).error.message)).toContain("second failure");
  });

  it("never retries a request that was aborted (the 90-second timeout or a closed tab)", async () => {
    const controller = new AbortController();
    controller.abort();
    const m = tiers({ default: model("claude-sonnet-5-5", new Error("aborted")) });
    const r = run("default", m, { abortSignal: controller.signal });
    await collect(r.chunks);
    expect(r.started).toEqual(["default"]);
    expect(r.retries).toEqual([]);
  });
});

describe("the chat route's abort timer", () => {
  it("streamText emits `start` before the HTTP request, so the first chunk proves nothing", async () => {
    let release!: () => void;
    let requested = false;
    const hanging = new MockLanguageModelV3({
      provider: "anthropic.messages",
      modelId: "claude-sonnet-5-5",
      doStream: async () => {
        requested = true;
        await new Promise<void>((res) => (release = res));
        return { stream: convertArrayToReadableStream<StreamPart>(textStream("late")) };
      },
    });
    const it = streamText({ model: hanging, prompt: "hi", maxRetries: 0 }).fullStream[Symbol.asyncIterator]();
    const first = await it.next();
    expect(first.value?.type).toBe("start");
    // The provider call has not answered yet: a timer cleared here would no
    // longer protect a hanging request.
    await new Promise((r) => setTimeout(r, 0));
    expect(requested).toBe(true);
    const nextPromise = it.next();
    let settled = false;
    void nextPromise.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    release();
    expect((await nextPromise).value?.type).toBe("start-step");
  });
});

describe("tierRetryTextResponse", () => {
  it("streams the retry's text as plain text", async () => {
    const r = run("complex", tiers({ complex: model("claude-opus-5-5", new Error("boom")) }));
    const res = tierRetryTextResponse(r.chunks, { failureText: "Try again." });
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe("from sonnet");
  });

  it("sends the failure line, not an empty body, when the retry fails too", async () => {
    const onStreamError = vi.fn();
    const r = run(
      "default",
      tiers({ default: model("claude-sonnet-5-5", new Error("a")), fast: model("claude-haiku-5-5", new Error("b")) }),
    );
    const res = tierRetryTextResponse(r.chunks, { failureText: "Try again.", onStreamError, headers: { "x-request-id": "r1" } });
    expect(await res.text()).toBe("Try again.");
    expect(res.headers.get("x-request-id")).toBe("r1");
    expect(onStreamError).toHaveBeenCalledTimes(1);
  });

  it("sends the failure line when both tiers refuse", async () => {
    const r = run(
      "default",
      tiers({
        default: model("claude-sonnet-5-5", textStream("", "content-filter")),
        fast: model("claude-haiku-5-5", textStream("", "content-filter")),
      }),
    );
    expect(await tierRetryTextResponse(r.chunks, { failureText: "Try again." }).text()).toBe("Try again.");
  });
});

describe("routes use the Claude tier retry, never Groq", () => {
  const read = (rel: string) => readFileSync(path.resolve(__dirname, "../../..", rel), "utf8");
  const routes = [
    "app/api/chat/route.ts",
    "app/api/captain-intake/route.ts",
    "app/api/cockpit/director-chat/route.ts",
  ];

  it.each(routes)("%s streams through fullStreamWithTierRetry with no Groq fallback", (rel) => {
    const src = read(rel);
    expect(src).toContain("fullStreamWithTierRetry(");
    expect(src).not.toMatch(/models\.fallback/);
    expect(src).not.toMatch(/toTextStreamResponse\(/);
  });

  it("the chat route clears its abort timer on the first chunk that is not `start`", () => {
    const src = read("app/api/chat/route.ts");
    expect(src).toContain('if (!firstChunkReceived && chunk.type !== "start")');
  });
});
