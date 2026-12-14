/** Lead sources: which emails may plant a client from a lead. Made-up data only. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LEAD_NOTICE_SENDERS, isLeadNoticeSender, isLeadSource, loadTrustedForwarders, readTrustedForwarders } from "../mail/lead-sources";

const FORWARDERS = new Set(["erin@team.example.test"]);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isLeadNoticeSender", () => {
  it("knows each lead-notice sender, ignoring case and spaces", () => {
    expect([...LEAD_NOTICE_SENDERS].sort()).toEqual(["leads@ellisrealty.ca", "leads@followupboss.com", "realtor-site@agentrunway.ca"]);
    expect(isLeadNoticeSender("leads@followupboss.com")).toBe(true);
    expect(isLeadNoticeSender(" Leads@EllisRealty.ca ")).toBe(true);
    expect(isLeadNoticeSender("REALTOR-SITE@agentrunway.ca")).toBe(true);
  });
  it("is false for anyone else, or nothing", () => {
    expect(isLeadNoticeSender("pat@example.test")).toBe(false);
    expect(isLeadNoticeSender("leads@followupboss.com.example.test")).toBe(false);
    expect(isLeadNoticeSender(null)).toBe(false);
    expect(isLeadNoticeSender("")).toBe(false);
  });
});

describe("isLeadSource", () => {
  it("a lead-notice sender is a lead source whatever the subject", () => {
    expect(isLeadSource({ from_address: "leads@followupboss.com", subject: "Lead assigned - Sam Sample - $249,900" }, new Set())).toBe(true);
    expect(isLeadSource({ from_address: "leads@ellisrealty.ca", subject: null }, new Set())).toBe(true);
    expect(isLeadSource({ from_address: "realtor-site@agentrunway.ca", subject: "General inquiry" }, new Set())).toBe(true);
  });

  it("a forward from a trusted forwarder is a lead source (Fw: or Fwd:, any case, leading spaces)", () => {
    for (const subject of ["Fwd: Showing request for 10 Example Court", "Fw: Showing request", "  FWD:General inquiry", "fw : x"]) {
      expect(isLeadSource({ from_address: "Erin@Team.Example.test", subject }, FORWARDERS)).toBe(true);
    }
  });

  it("a forward from someone not trusted is not", () => {
    expect(isLeadSource({ from_address: "stranger@example.test", subject: "Fwd: Showing request" }, FORWARDERS)).toBe(false);
  });

  it("a trusted forwarder's own mail (no forward prefix) is not", () => {
    for (const subject of ["Showing request for 10 Example Court", "Re: Fwd: Showing request", "About the Fwd: you sent", null]) {
      expect(isLeadSource({ from_address: "erin@team.example.test", subject }, FORWARDERS)).toBe(false);
    }
  });

  it("no sender is never a lead source", () => {
    expect(isLeadSource({ from_address: null, subject: "Fwd: x" }, FORWARDERS)).toBe(false);
  });
});

describe("loadTrustedForwarders", () => {
  function admin(result: { data: unknown; error: { code?: string; message?: string } | null } | Error) {
    const eq = vi.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    const select = vi.fn(() => ({ eq }));
    return { client: { from: vi.fn(() => ({ select })) } as never, eq, select };
  }

  it("returns the lowercased emails of trusted work contacts, any role", async () => {
    const a = admin({
      data: [
        { email: " Erin@Team.Example.test ", confirmed_at: "2026-12-01T00:00:00Z" },
        { email: "lee@law.example.test", confirmed_at: "2026-12-01T00:00:00Z" },
        { email: "saved@assistant.example.test", confirmed_at: null },
        { email: null, confirmed_at: "2026-12-01T00:00:00Z" },
      ],
      error: null,
    });
    const out = await loadTrustedForwarders(a.client, "user-1");
    expect([...out].sort()).toEqual(["erin@team.example.test", "lee@law.example.test"]);
    expect(a.eq).toHaveBeenCalledWith("user_id", "user-1");
  });

  it("fails closed on a database error, logging only the code", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const out = await loadTrustedForwarders(admin({ data: null, error: { code: "XX000", message: "row erin@team.example.test" } }).client, "user-1");
    expect(out.size).toBe(0);
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("XX000");
    expect(logged).not.toContain("erin@");
  });

  it("readTrustedForwarders reports a database error by throwing, with the code only", async () => {
    const err = await readTrustedForwarders(admin({ data: null, error: { code: "XX000", message: "row erin@team.example.test" } }).client, "user-1").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("XX000");
    expect(err.message).not.toContain("erin@");
  });

  it("fails closed when the read throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const out = await loadTrustedForwarders(admin(new Error("network down")).client, "user-1");
    expect(out.size).toBe(0);
  });
});
