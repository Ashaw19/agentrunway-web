/** Words on the "Connect Claude to Agent Runway" page. Pure. */
import type { ConsentProblem } from "@/app/oauth/consent/actions";

export const CONSENT_TITLE = "Connect Claude to Agent Runway";

export const CONSENT_BODY = [
  "If you allow this, Claude can read your clients, deals, expenses and tax figures in Agent Runway.",
  "It can also use Agent Runway's tools to make changes for you, such as adding a note to a client or logging an expense.",
  "To disconnect later, remove Agent Runway from your connectors in Claude's settings.",
] as const;

export const NOT_CLAUDE_TEXT =
  "This request didn't come from Claude, so Agent Runway won't connect it. If you didn't start it, close this page.";

export const PROBLEM_TEXT: Record<ConsentProblem, string> = {
  missing: "This link is missing its request. Start again from Claude's connector settings.",
  signed_out: "Sign in to Agent Runway, then start again from Claude's connector settings.",
  expired: "This request has expired or was already answered. Start again from Claude's connector settings.",
  not_claude: NOT_CLAUDE_TEXT,
  failed: "Agent Runway couldn't finish connecting. Start again from Claude's connector settings.",
  refused: "Not connected. Nothing was shared.",
};

export function problemText(value: unknown): string | null {
  return typeof value === "string" && value in PROBLEM_TEXT ? PROBLEM_TEXT[value as ConsentProblem] : null;
}
