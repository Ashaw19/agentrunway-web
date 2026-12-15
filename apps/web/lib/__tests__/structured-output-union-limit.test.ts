/**
 * Claude refuses a structured-output schema with more than 16 parameters
 * whose type is a union (a nullable field, a type array or an anyOf). The
 * API answers 400 "Schemas contains too many parameters with union types",
 * and every call fails. Mail understanding hit it on 2026-12-14 (22 unions)
 * after the lead object was added; no mail was read for a day and a half.
 *
 * This counts unions the way the request sends them: through the AI SDK's
 * own JSON Schema conversion. Every schema AR sends to Claude as structured
 * output belongs in SCHEMAS.
 */
import { describe, expect, it } from "vitest";
import { zodSchema } from "ai";
import type { z } from "zod";
import { mailUnderstandingSchema, mailUnderstandingWireSchema } from "../mail/understanding";
import { documentReadingSchema } from "../deals/document-reader";
import { PdfStatementSchema } from "../statement-import/pdf-extract";
import { ModelClassificationSchema } from "../statement-import/classify-model";
import { MorningBriefingSchema } from "../ai/precompute";
import * as aiOutputs from "@agent-runway/core/schemas/ai-outputs";

/** Claude's limit, from the API's own error message. */
const CLAUDE_UNION_LIMIT = 16;

type Json = Record<string, unknown>;

/** Nodes typed as a union: `anyOf`/`oneOf`, or a `type` array such as ["string","null"]. */
export function countUnionParameters(node: unknown): number {
  if (Array.isArray(node)) return node.reduce((n: number, v) => n + countUnionParameters(v), 0);
  if (!node || typeof node !== "object") return 0;
  const o = node as Json;
  const self = Array.isArray(o.type) || Array.isArray(o.anyOf) || Array.isArray(o.oneOf) ? 1 : 0;
  return self + Object.values(o).reduce((n: number, v) => n + countUnionParameters(v), 0);
}

const unions = (schema: z.ZodType) => countUnionParameters(zodSchema(schema).jsonSchema);

const SCHEMAS: Record<string, z.ZodType> = {
  mailUnderstandingWireSchema,
  documentReadingSchema,
  PdfStatementSchema,
  ModelClassificationSchema,
  MorningBriefingSchema,
  ...(Object.fromEntries(
    Object.entries(aiOutputs).filter(([k, v]) => k.endsWith("Schema") && typeof (v as z.ZodType)?.safeParse === "function"),
  ) as Record<string, z.ZodType>),
};

describe("structured output union limit", () => {
  it("counts the way Claude did on 2026-12-14 (the old mail schema had 22)", () => {
    expect(unions(mailUnderstandingSchema)).toBe(22);
  });

  for (const [name, schema] of Object.entries(SCHEMAS)) {
    it(`${name} stays within Claude's ${CLAUDE_UNION_LIMIT} union parameters`, () => {
      expect(unions(schema)).toBeLessThanOrEqual(CLAUDE_UNION_LIMIT);
    });
  }

  it("leaves mail understanding room to grow (at most 10)", () => {
    expect(unions(mailUnderstandingWireSchema)).toBeLessThanOrEqual(10);
  });
});
