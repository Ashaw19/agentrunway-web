/**
 * POST /api/chat/approve
 *
 * Executes a tool that was previously gated by needsApproval.
 * The frontend sends the original tool call details after the user confirms:
 * the website (cookie) and the phone app (Bearer token), hence getRequestUser.
 *
 * Every 4xx here is answered before the tool runs, and the phone relies on
 * that: it lets a card be tapped again after a 4xx, never after a 5xx.
 *
 * Body: { toolName: string, args: Record<string, unknown>, toolCallId?: string }
 * Returns: { result: string }
 *
 * The tool runs on a client whose fetch is `ledgerFetch`, inside a ledger
 * context for its tool call, so every row it writes is recorded in
 * ai_run_writes with the row before and after (lib/ai/write-ledger.ts).
 * That is what the AI activity page lists and undoes.
 */

import { NextRequest, NextResponse } from "next/server";
import { getRequestUser } from "@/lib/supabase/request-user";
import { requirePro } from "@/lib/require-pro";
import { createAgentTools, NEEDS_APPROVAL_TOOLS } from "@/lib/ai/tools";
import { ledgerFetch, withWriteLedger } from "@/lib/ai/write-ledger";
import { UNSURE_WRITE_COPY } from "@agent-runway/core/lib/unsure-write";
import { log } from "@/lib/logger";

export async function POST(req: NextRequest) {
  // ── Auth guard ──────────────────────────────────────────────────────────
  const auth = await getRequestUser(req, { fetch: ledgerFetch });
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { user, supabase } = auth;

  const proCheck = await requirePro(supabase, user.id);
  if (!proCheck.allowed) return proCheck.response!;

  // ── Parse & validate ────────────────────────────────────────────────────
  let toolName: unknown, args: unknown, toolCallId: unknown;
  try {
    ({ toolName, args, toolCallId } = await req.json());
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  if (typeof toolName !== "string" || !toolName) {
    return NextResponse.json({ error: "Missing toolName" }, { status: 400 });
  }
  if (!args || typeof args !== "object") {
    return NextResponse.json({ error: "Missing args" }, { status: 400 });
  }

  // Only allow execution of tools that are in the approval gate set
  if (!NEEDS_APPROVAL_TOOLS.has(toolName)) {
    log.warn({ toolName }, "[approve] Attempted to approve non-gated tool");
    return NextResponse.json({ error: "Tool does not require approval" }, { status: 403 });
  }

  // ── Execute the tool ────────────────────────────────────────────────────
  try {
    const allTools = withWriteLedger(createAgentTools(supabase, user.id), {
      userId: user.id,
      source: "approval",
    });
    const targetTool = allTools[toolName];

    if (!targetTool || !("execute" in targetTool) || typeof targetTool.execute !== "function") {
      return NextResponse.json({ error: "Tool not found" }, { status: 404 });
    }

    log.info({ toolName, userId: user.id }, "[approve] Executing approved tool");

    // The execute function expects the parsed args object.
    // Pass a minimal options object — the tool only uses the args.
    const executeFn = targetTool.execute as (args: unknown, options?: unknown) => Promise<unknown>;
    // The chat's own tool call id, so the ledger groups this action's writes
    // under the card the agent approved.
    const callId =
      typeof toolCallId === "string" && toolCallId.trim()
        ? toolCallId.trim().slice(0, 120)
        : `approved-${crypto.randomUUID()}`;
    const result = await executeFn(args, {
      toolCallId: callId,
      messages: [],
      abortSignal: new AbortController().signal,
    });

    log.info({ toolName, userId: user.id }, "[approve] Tool executed successfully");

    return NextResponse.json({ result: String(result) });
  } catch (err) {
    // Full error details stay in the server log (Sentry-captured via log.error).
    // Client receives a generic message to avoid leaking internals (DB schema
    // hints, column names, constraint details, etc.) to an authenticated user.
    log.error({ toolName, err, userId: user.id }, "[approve] Tool execution failed");
    return NextResponse.json(
      { error: UNSURE_WRITE_COPY },
      { status: 500 },
    );
  }
}
