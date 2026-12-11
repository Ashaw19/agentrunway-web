/** The "Connect Claude to Agent Runway" page's rules and words. Made-up ids only. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cleanAuthorizationId, isAllowedRedirect } from "@/lib/oauth/consent-rules";
import { CONSENT_BODY, CONSENT_TITLE, NOT_CLAUDE_TEXT, PROBLEM_TEXT, problemText } from "@/lib/oauth/consent-copy";

describe("isAllowedRedirect", () => {
  it("allows Claude's connector callback, with the code and state Supabase adds", () => {
    expect(isAllowedRedirect("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirect("https://claude.ai/api/mcp/auth_callback?code=abc&state=xyz")).toBe(true);
    expect(isAllowedRedirect("https://claude.com/api/mcp/auth_callback?code=abc")).toBe(true);
  });

  it("refuses anything else, including lookalikes", () => {
    for (const uri of [
      "http://claude.ai/api/mcp/auth_callback",
      "https://claude.ai/api/mcp/auth_callback/extra",
      "https://claude.ai/other",
      "https://claude.ai.evil.example/api/mcp/auth_callback",
      "https://evil.example/api/mcp/auth_callback",
      "https://user@claude.ai/api/mcp/auth_callback",
      "https://claude.ai:8443/api/mcp/auth_callback",
      "https://claude.ai/api/mcp/auth_callback#x",
      "claude.ai/api/mcp/auth_callback",
      "javascript:alert(1)",
      "",
      null,
      42,
    ]) {
      expect(isAllowedRedirect(uri), String(uri)).toBe(false);
    }
  });
});

describe("cleanAuthorizationId", () => {
  it("takes a plain token and nothing else", () => {
    expect(cleanAuthorizationId("a1b2c3d4-e5f6_7890")).toBe("a1b2c3d4-e5f6_7890");
    for (const v of ["short", "has space here", "../../etc", "x".repeat(129), null, undefined, 5]) {
      expect(cleanAuthorizationId(v), String(v)).toBeNull();
    }
  });
});

describe("consent wording", () => {
  it("says plainly what connecting allows and how to undo it, with no dashes", () => {
    const all = [CONSENT_TITLE, ...CONSENT_BODY, NOT_CLAUDE_TEXT, ...Object.values(PROBLEM_TEXT)].join("\n");
    expect(all).not.toMatch(/[–—]/);
    expect(CONSENT_BODY.join(" ")).toMatch(/read your clients, deals, expenses and tax figures/);
    expect(CONSENT_BODY.join(" ")).toMatch(/remove Agent Runway from your connectors/);
    expect(problemText("refused")).toBe("Not connected. Nothing was shared.");
    expect(problemText("bogus")).toBeNull();
    expect(problemText(undefined)).toBeNull();
  });
});

describe("wiring", () => {
  const root = path.join(__dirname, "..", "..");
  const actions = readFileSync(path.join(root, "app/oauth/consent/actions.ts"), "utf8");
  const page = readFileSync(path.join(root, "app/oauth/consent/page.tsx"), "utf8");
  const config = readFileSync(path.join(root, "next.config.ts"), "utf8");

  it("approves only after re-checking the redirect, and never sends the browser anywhere but Claude", () => {
    expect(actions.indexOf("isAllowedRedirect(details.data.redirect_uri)")).toBeLessThan(actions.indexOf("approveAuthorization("));
    expect(actions).toMatch(/if \(redirectUrl && isAllowedRedirect\(redirectUrl\)\) redirect\(redirectUrl\)/);
    expect(page).toMatch(/fromClaude && \(/);
  });

  it("lets the consent form hand the browser back to Claude", () => {
    expect(config).toMatch(/form-action 'self' https:\/\/claude\.ai https:\/\/claude\.com/);
  });
});
