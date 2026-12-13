/**
 * POST /api/connector/tools
 *
 * The Claude connector's bridge (lib/connector/bridge.ts): Flight Crew's tools
 * for Claude and Duet. Called only by the mcp-server Edge Function, with the
 * user's own Supabase token (the one Claude got through OAuth) as a Bearer
 * header; a request without one is refused before anything runs.
 *
 * Body { action: "list" } → 200 { tools: BridgeToolInfo[] }
 * Body { action: "call", name, arguments } → 200 { text, isError }
 * 400 bad body; 401 no or bad token; 403 not Pro; 429 rate limited (120 calls a
 * minute: checkRateLimit's window is in minutes).
 *
 * Writes go on AI activity "from the connector": the tools get a client whose
 * fetch is ledgerFetch and run inside withWriteLedger (source "mcp").
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestUser } from "@/lib/supabase/request-user";
import { requirePro } from "@/lib/require-pro";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { ledgerFetch, withWriteLedger } from "@/lib/ai/write-ledger";
import { bridgeToolSet, listBridgeTools, runBridgeTool } from "@/lib/connector/bridge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Drafting tools call a model; an "always" receipt answer can settle 25 receipts. */
export const maxDuration = 60;
// The connector waits 50 s (bridge-client.ts), inside this limit.

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }),
  z.object({
    action: z.literal("call"),
    name: z.string().min(1).max(80),
    arguments: z.record(z.string(), z.unknown()).optional(),
  }),
]);

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(req: Request): Promise<NextResponse> {
  if (!req.headers.get("authorization")?.startsWith("Bearer ")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  }
  const auth = await getRequestUser(req, { fetch: ledgerFetch, bearerOnly: true });
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { supabase, user } = auth;

  const pro = await requirePro(supabase, user.id);
  if (!pro.allowed) return pro.response!;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400, headers: NO_STORE });
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request body" }, { status: 400, headers: NO_STORE });

  const rl = await checkRateLimit(user.id, "connector_tool", 120, 1);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please wait before trying again." },
      { status: 429, headers: { ...rateLimitHeaders(rl), ...NO_STORE } },
    );
  }

  const tools = withWriteLedger(bridgeToolSet(supabase, user.id), { userId: user.id, source: "mcp" });
  if (parsed.data.action === "list") {
    return NextResponse.json({ tools: await listBridgeTools(tools) }, { headers: NO_STORE });
  }
  const result = await runBridgeTool(tools, parsed.data.name, parsed.data.arguments ?? {}, {
    toolCallId: `connector-${crypto.randomUUID()}`,
    supabase,
    userId: user.id,
  });
  return NextResponse.json(result, { headers: NO_STORE });
}
