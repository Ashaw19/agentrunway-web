import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { getAnalyticsTools } from "./analytics.ts";
import { getTransactionTools } from "./transactions.ts";
import { getPipelineTools } from "./pipeline.ts";
import { getOpportunityTools } from "./opportunities.ts";
import { getCrmTools } from "./crm.ts";
import { getExpenseTools } from "./expenses.ts";
import { getLogbookTools } from "./logbook.ts";
import { getOutreachTools } from "./outreach.ts";
import { getSettingsTools } from "./settings.ts";
import { getCaptureTools } from "./capture.ts";
import { getConsentTools } from "./consent.ts";
import { getAiActivityTools } from "./ai-activity.ts";
import { getStatementImportTools } from "./statement-import.ts";
import { getNextUpTools } from "./next-up.ts";

// MCP tool annotations (per MCP spec).
// These are behavioral hints for clients — they do NOT enforce anything
// server-side. Claude and other clients use them to pick better UX (e.g.
// read-only tools can be called without a confirmation prompt, titles are
// shown in tool pickers, closed-world tools don't need network warnings).
export interface McpToolAnnotations {
  /** Human-readable title for UI display (e.g. "Year-End Forecast"). */
  title?: string;
  /** True if the tool does not modify the user's environment. */
  readOnlyHint?: boolean;
  /** True if the tool may perform destructive updates (default assumption when readOnly is false). */
  destructiveHint?: boolean;
  /** True if repeated calls with the same args have no additional effect. */
  idempotentHint?: boolean;
  /** True if the tool interacts with external systems / the open internet. */
  openWorldHint?: boolean;
}

// Each tool: name, description, JSON Schema for input, async handler, and optional annotations.
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  handler: (args: unknown) => Promise<McpToolResult>;
}

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/**
 * `accessToken` is the caller's own Supabase session token (the Bearer token
 * this request came with). capture_note uses it to call the web app's
 * /api/voice-extract as that user, and the Next up tools to read
 * /api/next-up as that user.
 */
export interface ToolRegistryOptions {
  /**
   * The names of the tools this connector offers through the web app (the
   * bridge, ../bridge-client.ts). get_server_info adds them to its list.
   */
  moreToolNames?: () => Promise<string[]>;
}

export function buildToolRegistry(
  supabase: SupabaseClient,
  userId: string,
  accessToken: string,
  opts: ToolRegistryOptions = {},
): McpTool[] {
  const tools: McpTool[] = [
    // Always available
    {
      name: "get_server_info",
      description:
        "Returns information about the Agent Runway MCP server, its version, and every tool it offers right now (its own and the app's), with the count.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        title: "Agent Runway Server Info",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      // Built from the tools actually registered here plus the ones offered
      // through the web app, never typed out (a typed list said "41 tools"
      // long after the connector offered more).
      handler: async () => {
        const own = tools.map((t) => t.name);
        let more: string[] = [];
        let moreUnavailable = false;
        try {
          more = opts.moreToolNames ? (await opts.moreToolNames()).filter((n) => !own.includes(n)) : [];
        } catch {
          moreUnavailable = true;
        }
        if (opts.moreToolNames && more.length === 0) moreUnavailable = true;
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  name: "Agent Runway",
                  version: "1.1.0",
                  description:
                    "Real estate business software for Canadian agents: transactions, the pipeline of potential deals, CRM, expenses, mileage, taxes, forecasts, the email assistant's morning list and AI activity.",
                  url: "https://agentrunway.ca",
                  tool_count: own.length + more.length,
                  connector_tools: own.length,
                  app_tools: more.length,
                  available_tools: [...own, ...more],
                  ...(moreUnavailable
                    ? { note: "The app's own tools couldn't be listed just now; only this connector's tools are shown." }
                    : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      },
    },
    // Domain tools — populated per step
    ...getAnalyticsTools(supabase, userId),    // Step 4
    ...getTransactionTools(supabase, userId),  // Step 5
    ...getPipelineTools(supabase, userId),     // Step 6
    ...getOpportunityTools(supabase, userId),  // Pre-Transactional Opportunities
    ...getCrmTools(supabase, userId),          // Step 7
    ...getExpenseTools(supabase, userId),      // Step 8
    ...getLogbookTools(supabase, userId),      // Vehicle logbook
    ...getOutreachTools(supabase, userId),     // Step 9
    ...getSettingsTools(supabase, userId),     // Step 9
    ...getCaptureTools(supabase, userId, accessToken), // Note capture (2026-10-18)
    ...getConsentTools(supabase, userId),      // CASL consent ledger (00183)
    ...getAiActivityTools(supabase, userId),   // AI run ledger (00182)
    ...getStatementImportTools(supabase, userId), // Statement imports
    ...getNextUpTools(supabase, userId, accessToken), // Next up (2026-10-19)
  ];
  return tools;
}
