/**
 * Quebec geo-redirect: pages and app APIs are redirected, cron routes never
 * are (the pg_cron mail-sync call can arrive from a Montreal data centre).
 */
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@supabase/ssr", () => ({
  createServerClient: () => ({
    auth: { getUser: async () => ({ data: { user: null } }) },
  }),
}));

import { quebecRedirectApplies, updateSession } from "@/lib/supabase/middleware";

const QC = { "x-vercel-ip-country": "CA", "x-vercel-ip-country-region": "QC" };

function req(path: string, headers: Record<string, string> = QC, method = "GET") {
  return new NextRequest(new URL(path, "https://agentrunway.example.test"), { headers, method });
}

describe("quebecRedirectApplies", () => {
  it("redirects a Quebec visitor on a page", () => {
    expect(quebecRedirectApplies("/", "CA", "QC", false)).toBe(true);
    expect(quebecRedirectApplies("/pricing", "CA", "QC", false)).toBe(true);
  });

  it("never redirects cron routes", () => {
    expect(quebecRedirectApplies("/api/cron/mail-sync", "CA", "QC", false)).toBe(false);
    expect(quebecRedirectApplies("/api/cron/other-job", "CA", "QC", false)).toBe(false);
  });

  it("keeps the restriction on other API routes (the phone app)", () => {
    expect(quebecRedirectApplies("/api/anything", "CA", "QC", false)).toBe(true);
    expect(quebecRedirectApplies("/api/cronjob", "CA", "QC", false)).toBe(true);
  });

  it("leaves /quebec, the bypass cookie and other regions alone", () => {
    expect(quebecRedirectApplies("/quebec", "CA", "QC", false)).toBe(false);
    expect(quebecRedirectApplies("/quebec/fr", "CA", "QC", false)).toBe(false);
    expect(quebecRedirectApplies("/", "CA", "QC", true)).toBe(false);
    expect(quebecRedirectApplies("/", "CA", "NB", false)).toBe(false);
    expect(quebecRedirectApplies("/", null, null, false)).toBe(false);
  });
});

describe("updateSession", () => {
  it("does not redirect POST /api/cron/mail-sync from Quebec", async () => {
    const res = await updateSession(req("/api/cron/mail-sync", QC, "POST"));
    expect(res.status).not.toBeGreaterThanOrEqual(300);
    expect(res.headers.get("location")).toBeNull();
  });

  it("does not redirect POST /api/connector/tools from Quebec (the connector's data centre)", async () => {
    const res = await updateSession(req("/api/connector/tools", QC, "POST"));
    expect(res.headers.get("location")).toBeNull();
  });

  it("still redirects a Quebec page visit to /quebec", async () => {
    const res = await updateSession(req("/"));
    expect(res.headers.get("location")).toContain("/quebec");
  });
});
