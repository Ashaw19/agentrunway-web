import { describe, expect, it, vi } from "vitest";

const status = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("@agent-runway/core/engines/casl-consent-engine", () => ({ consentStatus: () => status.value }));

import { contactConsent } from "../contact-consent";

const data = { inputs: {} } as never;

describe("contactConsent", () => {
  it("lets a covered channel through, and warns on the one that isn't", async () => {
    status.value = { sms: { canMessage: false, state: "lapsed", reason: "Lapsed." }, email: { canMessage: true, state: "implied", reason: "" } };
    expect(await contactConsent("email", async () => data)).toEqual({ kind: "ok" });
    expect(await contactConsent("sms", async () => data)).toEqual({ kind: "warn", state: "lapsed", reason: "Lapsed." });
  });

  it("says the check didn't finish when it fails, finds no client, or takes too long", async () => {
    expect(await contactConsent("sms", async () => { throw new Error("offline"); })).toEqual({ kind: "unknown" });
    expect(await contactConsent("sms", async () => null)).toEqual({ kind: "unknown" });
    expect(await contactConsent("sms", () => new Promise(() => {}), 5)).toEqual({ kind: "unknown" });
  });
});
