/**
 * One extraction model call for the history import (app/api/import-history):
 * Haiku (fast, cheap) first, Sonnet when Haiku fails or declines.
 *
 * A refusal is not an error: the call resolves with finish reason
 * `content-filter` and little or no text. Before this check the empty text
 * went on to the JSON parser and was logged as "JSON parse failed", which
 * hid the real cause. Haiku 5.5 has no server-side refusal fallback, so a
 * Haiku refusal is retried on Sonnet here; if Sonnet also declines, the call
 * throws EXTRACTION_REFUSED, which the route turns into its own message.
 */

/** Error message thrown when both models decline the document. */
export const EXTRACTION_REFUSED = "EXTRACTION_REFUSED";

export interface ExtractionCallResult {
  raw: string;
  truncated: boolean;
}

type ModelCall = { text: string; finishReason: string };

/**
 * Run `make` on `primary`, then once on `fallback` if the primary call throws
 * or is refused. `make` builds the generateText call for a given model, so
 * the text and vision paths share this while keeping full SDK typing.
 */
export async function runExtractionCall<M>(
  make: (model: M) => Promise<ModelCall>,
  models: { primary: M; fallback: M },
  warn: (message: string, detail?: unknown) => void = (message, detail) => console.warn(message, detail ?? ""),
): Promise<ExtractionCallResult> {
  let first: ModelCall;
  try {
    first = await make(models.primary);
  } catch (primaryErr) {
    warn("[import] Primary model (Haiku) failed, falling back to Sonnet:", primaryErr);
    return finish(await make(models.fallback));
  }

  if (first.finishReason !== "content-filter") return finish(first);

  warn("[import] Primary model (Haiku) declined the document (content-filter), trying Sonnet");
  const second = await make(models.fallback);
  if (second.finishReason === "content-filter") {
    warn("[import] Fallback model (Sonnet) also declined the document (content-filter)");
    throw new Error(EXTRACTION_REFUSED);
  }
  return finish(second);
}

function finish({ text, finishReason }: ModelCall): ExtractionCallResult {
  if (finishReason === "content-filter") throw new Error(EXTRACTION_REFUSED);
  return { raw: text, truncated: finishReason === "length" };
}
