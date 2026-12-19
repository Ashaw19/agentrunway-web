/**
 * apps/mobile/lib/flight-crew/stream.ts
 *
 * Parses the Vercel AI SDK data-stream protocol emitted by `/api/chat`.
 * Mirrors the parser in `apps/web/components/ai-chat.tsx`
 * (`parseDataStreamChunk`).
 *
 * The wire format is line-delimited, where each line looks like:
 *   `<prefix>:<json-payload>\n`
 *
 * Prefixes we surface on mobile:
 *   - `0` — text delta (payload is a JSON string)
 *   - `9` — tool-call start (payload is { toolName })
 *   - `b` — tool-call requires user approval (payload is the full approval
 *           record: lib/flight-crew/approvals.ts). One reply can hold several.
 *
 * Other prefixes (a/e/d) are intentionally ignored.
 *
 * Why we don't use the Vercel AI SDK's React client on mobile:
 *   - The web ai-chat.tsx already hand-rolls the parser to drive a custom
 *     handoff auto-router. Mobile needs the same control surface, so we
 *     re-implement the parser instead of pulling a heavier dependency.
 *   - Keeps Phase A free of ai-sdk peer dependencies on the mobile side.
 *
 * See `memory/project_mobile_parity_audit_2026-05-26.md` gap #1.
 */

import type { ApprovalRequest } from "./approvals";

export interface ParsedChunk {
  /** Concatenated text deltas in this chunk. */
  text: string;
  /** Most recent tool-call start name, or null. */
  toolName: string | null;
  /** Changes waiting for a yes, in order. */
  approvals: ApprovalRequest[];
}

/**
 * Parse a raw stream chunk (may contain multiple lines) into structured
 * deltas. Lines that don't match the protocol are silently skipped.
 */
export function parseDataStreamChunk(raw: string): ParsedChunk {
  let text = "";
  let toolName: string | null = null;
  const approvals: ApprovalRequest[] = [];

  const lines = raw.split("\n");
  for (const line of lines) {
    if (!line) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx < 1) continue;
    const prefix = line.slice(0, colonIdx);
    const payload = line.slice(colonIdx + 1);

    if (prefix === "0") {
      try {
        text += JSON.parse(payload);
      } catch {
        /* skip malformed delta */
      }
    } else if (prefix === "9") {
      try {
        const parsed = JSON.parse(payload);
        if (parsed.toolName) toolName = parsed.toolName;
      } catch {
        /* skip */
      }
    } else if (prefix === "b") {
      try {
        const parsed = JSON.parse(payload);
        if (parsed.toolCallId && parsed.toolName) {
          approvals.push({
            toolCallId: String(parsed.toolCallId),
            toolName: String(parsed.toolName),
            args: parsed.args && typeof parsed.args === "object" ? parsed.args : {},
            description: String(parsed.description ?? ""),
          });
        }
      } catch {
        /* skip */
      }
    }
  }

  return { text, toolName, approvals };
}

/**
 * Where the complete lines in `body` end, from `consumed` on. The network
 * hands the reply over in pieces that can stop mid-line; the rest of a cut
 * line is left for the next piece. Once the reply is `done`, all of it counts.
 */
export function completeUpTo(body: string, consumed: number, done: boolean): number {
  if (done) return body.length;
  const end = body.lastIndexOf("\n") + 1;
  return end > consumed ? end : consumed;
}
