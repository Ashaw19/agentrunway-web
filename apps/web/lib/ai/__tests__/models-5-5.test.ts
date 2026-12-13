/**
 * The 5.5 model tiers (lib/ai/provider.ts): what each one actually sends to
 * Anthropic. The 5.5 models refuse temperature, a forced tool call and (on
 * Sonnet and Opus) disabled thinking, so the request body is the contract.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateText, Output } from "ai";
import { z } from "zod";

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ from: () => ({ insert: async () => ({ error: null }), upsert: async () => ({ error: null }) }) }),
}));

process.env.ANTHROPIC_API_KEY ??= "test-key";
process.env.GROQ_API_KEY ??= "test-key";
const { models } = await import("../provider");

type Body = Record<string, unknown>;
let bodies: Array<{ body: Body; beta: string }> = [];
let originalFetch: typeof fetch;

const reply = (content: unknown[]) =>
  new Response(
    JSON.stringify({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "x",
      content,
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 5 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

beforeEach(() => {
  originalFetch = globalThis.fetch;
  bodies = [];
  globalThis.fetch = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    bodies.push({ body: JSON.parse(String(init?.body)) as Body, beta: headers.get("anthropic-beta") ?? "" });
    return reply([{ type: "text", text: '{"ok":true}' }]);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const ask = (model: (typeof models)[keyof typeof models], extra: Record<string, unknown> = {}) =>
  generateText({ model: model as never, prompt: "hi", temperature: 0.7, maxOutputTokens: 256, ...extra });

describe("5.5 model tiers", () => {
  it("fast is Haiku 5.5 with thinking off and no temperature", async () => {
    await ask(models.fast);
    const { body } = bodies[0];
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body.temperature).toBeUndefined();
    expect(body.fallbacks).toBeUndefined();
  });

  it("default is Sonnet 5.5 with thinking at its lowest (between_tools), refusal fallback, no temperature", async () => {
    await ask(models.default);
    const { body, beta } = bodies[0];
    expect(body.model).toBe("claude-sonnet-5-5");
    expect(body.thinking).toEqual({ type: "between_tools" });
    expect(body.temperature).toBeUndefined();
    expect(body.fallbacks).toBe("default");
    expect(beta).toContain("server-side-fallback-2026-07-01");
  });

  it("the caller's own effort survives the defaults", async () => {
    await ask(models.default, { providerOptions: { anthropic: { effort: "low" } } });
    const oc = bodies[0].body.output_config as Record<string, unknown> | undefined;
    expect(oc?.effort).toBe("low");
    expect(bodies[0].body.thinking).toEqual({ type: "between_tools" });
  });

  it("complex is Opus 5.5: adaptive thinking (never disabled), refusal fallback, task budget", async () => {
    await generateText({ model: models.complex as never, prompt: "hi", maxOutputTokens: 16000 });
    const { body } = bodies[0];
    expect(body.model).toBe("claude-opus-5-5");
    expect((body.thinking as { type?: string } | undefined)?.type ?? "adaptive").not.toBe("disabled");
    expect(body.fallbacks).toBe("default");
    expect((body.output_config as { task_budget?: unknown }).task_budget).toBeDefined();
  });

  it("structured output uses the native format, not a forced tool call", async () => {
    await generateText({
      model: models.default as never,
      prompt: "hi",
      output: Output.object({ schema: z.object({ ok: z.boolean() }) }),
    });
    const { body } = bodies[0];
    const tc = body.tool_choice as { type?: string } | undefined;
    expect(tc?.type === "any" || tc?.type === "tool").toBe(false);
    expect((body.output_config as { format?: unknown } | undefined)?.format).toBeDefined();
  });

  it("mail understanding stays Sonnet 5.5 with adaptive thinking and refusal fallback", async () => {
    await generateText({ model: models.mailUnderstand as never, prompt: "hi" });
    const { body } = bodies[0];
    expect(body.model).toBe("claude-sonnet-5-5");
    expect((body.thinking as { type?: string } | undefined)?.type).not.toBe("between_tools");
    expect(body.fallbacks).toBe("default");
  });
});
