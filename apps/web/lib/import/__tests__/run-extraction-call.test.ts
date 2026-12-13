/**
 * The history import's model call (lib/import/chunking/run-extraction-call.ts):
 * Haiku first, Sonnet when Haiku throws or declines, and a refusal reported
 * as EXTRACTION_REFUSED instead of a "JSON parse failed". Runs real
 * generateText calls against the AI SDK's mock model; no network.
 */
import { describe, expect, it, vi } from "vitest";
import { generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { EXTRACTION_REFUSED, runExtractionCall } from "../chunking/run-extraction-call";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

const JSON_REPLY = '{"year":2026,"deals":[]}';

function model(id: string, reply: { text: string; finish: "stop" | "length" | "content-filter" } | Error) {
  return new MockLanguageModelV3({
    provider: "anthropic.messages",
    modelId: id,
    doGenerate: async () => {
      if (reply instanceof Error) throw reply;
      return {
        content: reply.text ? [{ type: "text", text: reply.text }] : [],
        finishReason: { unified: reply.finish, raw: reply.finish === "content-filter" ? "refusal" : "end_turn" },
        usage,
        warnings: [],
      };
    },
  });
}

const call = (haiku: MockLanguageModelV3, sonnet: MockLanguageModelV3, warn = vi.fn()) =>
  runExtractionCall(
    (m: MockLanguageModelV3) => generateText({ model: m, prompt: "extract", maxRetries: 0 }),
    { primary: haiku, fallback: sonnet },
    warn,
  );

describe("runExtractionCall", () => {
  it("returns Haiku's answer when it answers", async () => {
    const sonnet = model("claude-sonnet-5-5", { text: "unused", finish: "stop" });
    const out = await call(model("claude-haiku-5-5", { text: JSON_REPLY, finish: "stop" }), sonnet);
    expect(out).toEqual({ raw: JSON_REPLY, truncated: false });
    expect(sonnet.doGenerateCalls).toHaveLength(0);
  });

  it("flags a length stop as truncated", async () => {
    const out = await call(
      model("claude-haiku-5-5", { text: '{"year":2026,"deals":[', finish: "length" }),
      model("claude-sonnet-5-5", { text: "unused", finish: "stop" }),
    );
    expect(out.truncated).toBe(true);
  });

  it("moves to Sonnet when Haiku throws", async () => {
    const out = await call(
      model("claude-haiku-5-5", new Error("overloaded")),
      model("claude-sonnet-5-5", { text: JSON_REPLY, finish: "stop" }),
    );
    expect(out.raw).toBe(JSON_REPLY);
  });

  it("treats a Haiku refusal as a refusal and asks Sonnet, instead of parsing empty text", async () => {
    const warn = vi.fn();
    const out = await call(
      model("claude-haiku-5-5", { text: "", finish: "content-filter" }),
      model("claude-sonnet-5-5", { text: JSON_REPLY, finish: "stop" }),
      warn,
    );
    expect(out.raw).toBe(JSON_REPLY);
    expect(warn.mock.calls[0][0]).toMatch(/declined the document \(content-filter\)/);
  });

  it("throws EXTRACTION_REFUSED when Sonnet declines too", async () => {
    await expect(
      call(
        model("claude-haiku-5-5", { text: "", finish: "content-filter" }),
        model("claude-sonnet-5-5", { text: "I can't help with that.", finish: "content-filter" }),
      ),
    ).rejects.toThrow(EXTRACTION_REFUSED);
  });

  it("throws EXTRACTION_REFUSED when Haiku fails and Sonnet declines", async () => {
    await expect(
      call(model("claude-haiku-5-5", new Error("500")), model("claude-sonnet-5-5", { text: "", finish: "content-filter" })),
    ).rejects.toThrow(EXTRACTION_REFUSED);
  });
});
