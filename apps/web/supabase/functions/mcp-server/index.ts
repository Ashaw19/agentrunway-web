/**
 * Agent Runway MCP Server — Supabase Edge Function
 *
 * Exposes Agent Runway business data to MCP-compatible AI clients
 * (Claude, Cursor, etc.) via the Model Context Protocol.
 *
 * Transport:  Streamable HTTP — manual JSON-RPC 2.0 handler
 *             (WebStandardStreamableHTTPServerTransport has a Deno
 *              subpath resolution issue; manual impl is simpler here)
 * Auth:       Bearer token: a Supabase user access token (JWT, ~1h expiry),
 *             either a session token or one issued by Supabase Auth's OAuth
 *             2.1 server (claude.ai custom connectors, Claude Duet). An
 *             unauthenticated call gets 401 + WWW-Authenticate pointing at
 *             the protected-resource metadata (auth-metadata.ts), served on
 *             GET <this URL>/.well-known/oauth-protected-resource. No API keys.
 * Gate:       Pro subscription or beta org membership required
 * Protocol:   negotiated, 2024-11-05 to 2025-11-25 (protocol.ts)
 * URL:        https://wlxkvnbncfzkmxzexgxt.supabase.co/functions/v1/mcp-server
 */

import { createClient } from "npm:@supabase/supabase-js@2";
import { checkIsPro } from "./pro-gate.ts";
import { isMetadataPath, protectedResourceMetadata, wwwAuthenticate } from "./auth-metadata.ts";
import { buildToolRegistry } from "./tools/index.ts";
import { createConnectorLedger, saveLedgerRows } from "./ledger.ts";
import { bridgeCallTool, bridgedCallName, bridgedProtocolTools, fetchBridgeList } from "./bridge-client.ts";
import { appUrl } from "./lib/app-url.ts";
import {
  handleRpcMessage,
  toHttpResponseInit,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ProtocolTool,
  type UsageLogger,
} from "./protocol.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, mcp-session-id, mcp-protocol-version, last-event-id",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
};

// ── Request handler ────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  // CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // OAuth discovery: the protected-resource metadata is public.
  if (req.method === "GET" && isMetadataPath(new URL(req.url).pathname)) {
    return new Response(JSON.stringify(protectedResourceMetadata(SUPABASE_URL)), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300", ...CORS_HEADERS },
    });
  }

  // Only accept POST for MCP
  if (req.method !== "POST") {
    return jsonError(405, "Method not allowed.");
  }

  // ── Auth: extract Bearer token ───────────────────────────────────────────
  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return unauthorized("Missing or invalid Authorization header.");
  }
  const token = authHeader.slice(7);

  // ── Auth: create RLS-enforced Supabase client ────────────────────────────
  // Its fetch records what a tool call writes, for AI activity (ledger.ts).
  const ledger = createConnectorLedger();
  const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` }, fetch: ledger.fetch },
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // ── Auth: verify user identity ───────────────────────────────────────────
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();

  if (userError || !user) {
    return unauthorized("Unauthorized. Please reconnect your Agent Runway account.", "invalid_token");
  }

  // ── Gate: Pro subscription required ──────────────────────────────────────
  const isPro = await checkIsPro(supabase, user.id);
  if (!isPro) {
    return jsonError(
      403,
      "MCP access requires an Agent Runway Pro subscription. Visit https://agentrunway.ca/settings to upgrade.",
    );
  }

  // ── MCP: parse JSON-RPC request ───────────────────────────────────────────
  let rpcRequest: JsonRpcRequest;
  try {
    rpcRequest = await req.json() as JsonRpcRequest;
  } catch {
    return mcpError(null, -32700, "Parse error");
  }

  // Only a single JSON-RPC message is supported. A batch (array), null or any
  // non-object body is answered with Invalid Request by the check below.
  if (!rpcRequest || typeof rpcRequest !== "object" || Array.isArray(rpcRequest) || rpcRequest.jsonrpc !== "2.0") {
    const badId = rpcRequest && typeof rpcRequest === "object" && !Array.isArray(rpcRequest) ? rpcRequest.id ?? null : null;
    return mcpError(badId, -32600, "Invalid Request");
  }

  // ── MCP: build tool registry & route ─────────────────────────────────────
  // McpTool is structurally compatible with ProtocolTool (same fields the
  // router reads); cast keeps the protocol layer free of the npm: import.
  const bridgeOpts = { baseUrl: appUrl() };
  const native = buildToolRegistry(supabase, user.id, token, {
    // get_server_info lists the app's tools too.
    moreToolNames: async () => (await fetchBridgeList(token, user.id, bridgeOpts)).map((t) => t.name),
  }) as unknown as ProtocolTool[];
  // Flight Crew's tools through the web app (bridge-client.ts): listed on
  // tools/list, and a call to a name the connector lacks goes straight there.
  // The connector's own tools always come first.
  const nativeNames = new Set(native.map((t) => t.name));
  const forwarded = bridgedCallName(rpcRequest, nativeNames);
  const tools =
    rpcRequest.method === "tools/list"
      ? [...native, ...bridgedProtocolTools(await fetchBridgeList(token, user.id, bridgeOpts), nativeNames, token, bridgeOpts)]
      : forwarded
        ? [...native, bridgeCallTool(forwarded, token, bridgeOpts)]
        : native;
  const handled = await handleRpcMessage(
    rpcRequest,
    tools,
    supabase as unknown as UsageLogger,
    user.id,
    {
      begin: (toolName) => ledger.begin(user.id, toolName),
      // Saved before the answer goes back, so AI activity shows the change
      // as soon as Claude says it's done. Only the service role writes the ledger.
      end: () => {
        const rows = ledger.end();
        return saveLedgerRows(rows.length ? ledgerWriter() : null, rows);
      },
    },
  );

  // Notifications (no id) → 202 Accepted, empty body, no JSON-RPC envelope.
  // Requests (with id) → 200 OK, JSON-RPC result/error envelope.
  const { status, body, headers } = toHttpResponseInit(handled, CORS_HEADERS);
  return new Response(body, { status, headers });
});

// ── Helpers ────────────────────────────────────────────────────────────────

/** The service-role client that saves AI activity rows (null without the key). */
function ledgerWriter() {
  if (!SUPABASE_SERVICE_ROLE_KEY) return null;
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

/** 401 with the header that tells an OAuth client where to sign in. */
function unauthorized(message: string, error?: "invalid_token"): Response {
  return new Response(JSON.stringify({ error: message }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": wwwAuthenticate(SUPABASE_URL, error),
      ...CORS_HEADERS,
    },
  });
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function mcpError(
  id: string | number | null,
  code: number,
  message: string,
): Response {
  const body: JsonRpcResponse = { jsonrpc: "2.0", id, error: { code, message } };
  return new Response(JSON.stringify(body), {
    status: 200, // MCP errors are returned as 200 with error in JSON-RPC body
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}
