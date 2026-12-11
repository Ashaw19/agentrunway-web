/**
 * The fallback model (used when a Claude call fails): Groq's GPT OSS 120B,
 * since Llama 3.3 70B was shut down on 2026-08-16. A reasoning model, so it
 * runs at low effort with room added for its thinking.
 */
import { describe, expect, it } from "vitest";
import {
  FALLBACK_MODEL_ID,
  FALLBACK_REASONING_HEADROOM,
  MODEL_PRICES,
  fallbackReasoningMiddleware,
  models,
} from "../provider";

type Params = Parameters<NonNullable<typeof fallbackReasoningMiddleware.transformParams>>[0]["params"];
const transform = (params: Partial<Params>) =>
  fallbackReasoningMiddleware.transformParams!({ type: "generate", params: params as Params, model: {} as never });

describe("fallback model", () => {
  it("is Groq's GPT OSS 120B, priced, never the shut-down Llama 3.3", () => {
    expect(FALLBACK_MODEL_ID).toBe("openai/gpt-oss-120b");
    expect((models.fallback as { modelId: string }).modelId).toBe("openai/gpt-oss-120b");
    expect((models.fallback as { provider: string }).provider).toMatch(/^groq/);
    expect(MODEL_PRICES["openai/gpt-oss-120b"]).toEqual({ input: 0.33, output: 0.71 });
    expect(MODEL_PRICES).not.toHaveProperty("llama-3.3-70b-versatile");
  });

  it("asks for low reasoning effort and adds headroom to the caller's output cap", async () => {
    const out = await transform({ maxOutputTokens: 200, prompt: [] });
    expect(out.maxOutputTokens).toBe(200 + FALLBACK_REASONING_HEADROOM);
    expect(out.providerOptions).toEqual({ groq: { reasoningEffort: "low" } });
  });

  it("leaves an uncapped call uncapped and keeps the caller's own Groq options", async () => {
    const out = await transform({ prompt: [], providerOptions: { groq: { reasoningEffort: "medium" }, other: { x: 1 } } });
    expect(out.maxOutputTokens).toBeUndefined();
    expect(out.providerOptions).toEqual({ groq: { reasoningEffort: "medium" }, other: { x: 1 } });
  });
});
