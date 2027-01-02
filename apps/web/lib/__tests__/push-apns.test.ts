/** Push to Apple (APNs): signing, payload, and how failures are read. Made-up keys and tokens only. */
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { APNS_TEAM_ID, apnsKeyFromEnv, apnsPayload, resetApnsTokenCache, sendApns, signApnsJwt, type ApnsPost } from "../push/apns";

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const key = { keyId: "KEY1234567", privateKey: pem };
const device = { token: "b".repeat(64), environment: "production" as const };
const NOW = new Date("2026-12-15T15:00:00.000Z");

beforeEach(() => resetApnsTokenCache());

describe("apnsKeyFromEnv", () => {
  it("is null without both settings", () => {
    expect(apnsKeyFromEnv({ APNS_KEY_ID: "K" } as never)).toBeNull();
    expect(apnsKeyFromEnv({ APNS_PRIVATE_KEY: pem } as never)).toBeNull();
  });
  it("accepts the key with real newlines or \\n escapes", () => {
    expect(apnsKeyFromEnv({ APNS_KEY_ID: " K1 ", APNS_PRIVATE_KEY: pem } as never)).toEqual({ keyId: "K1", privateKey: pem.trim() });
    const escaped = pem.trim().replace(/\n/g, "\\n");
    expect(apnsKeyFromEnv({ APNS_KEY_ID: "K1", APNS_PRIVATE_KEY: escaped } as never)?.privateKey).toBe(pem.trim());
  });
});

describe("signApnsJwt", () => {
  it("is an ES256 token Apple can check: kid, team as issuer, signed by the key", () => {
    const jwt = signApnsJwt(key, NOW);
    const [h, c, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEY1234567" });
    expect(JSON.parse(Buffer.from(c!, "base64url").toString())).toEqual({ iss: APNS_TEAM_ID, iat: NOW.getTime() / 1000 });
    const ok = verify("SHA256", Buffer.from(`${h}.${c}`), { key: createPublicKey(pem), dsaEncoding: "ieee-p1363" }, Buffer.from(sig!, "base64url"));
    expect(ok).toBe(true);
  });
});

describe("apnsPayload", () => {
  it("puts the link where the phone app reads it and clips long text", () => {
    const p = JSON.parse(apnsPayload({ title: "T".repeat(300), body: "Hi", url: "https://agentrunway.ca/assistant" }));
    expect(p.aps.alert.title).toHaveLength(120);
    expect(p.aps.alert.title.endsWith("…")).toBe(true);
    expect(p.aps.sound).toBe("default");
    expect(p.body).toEqual({ url: "https://agentrunway.ca/assistant" });
    expect(JSON.parse(apnsPayload({ title: "a", body: "b" })).body).toBeUndefined();
  });

  it("a confirmed showing rides along and wakes the app", () => {
    const showing = { id: "s1", address: "12 Sample Drive", startsAt: "2026-12-20T17:00:00.000Z", endsAt: "2026-12-20T17:30:00.000Z" };
    const p = JSON.parse(apnsPayload({ title: "a", body: "b", showing }));
    expect(p.showing).toEqual(showing);
    expect(p.aps["content-available"]).toBe(1);
    expect(JSON.parse(apnsPayload({ title: "a", body: "b" })).aps["content-available"]).toBeUndefined();
  });
});

describe("sendApns", () => {
  const answer = (...a: Array<{ status: number; reason?: string } | Error>): ApnsPost => {
    const queue = [...a];
    return vi.fn(async () => {
      const next = queue.shift() ?? { status: 200 };
      if (next instanceof Error) throw next;
      return { status: next.status, body: next.reason ? JSON.stringify({ reason: next.reason }) : "" };
    });
  };

  it("200 is sent", async () => {
    const post = answer({ status: 200 });
    expect(await sendApns(key, device, { title: "a", body: "b", collapseId: "x".repeat(80) }, { post, now: NOW })).toEqual({ ok: true, environment: "production" });
    const headers = vi.mocked(post).mock.calls[0]![2];
    expect(headers["apns-push-type"]).toBe("alert");
    expect(headers["apns-collapse-id"]).toHaveLength(64);
    expect(headers.authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it("410 Unregistered: the device is gone", async () => {
    expect(await sendApns(key, device, { title: "a", body: "b" }, { post: answer({ status: 410, reason: "Unregistered" }), now: NOW }))
      .toEqual({ ok: false, deviceGone: true, status: 410, reason: "Unregistered" });
  });

  it("a key problem (403) or Apple being busy is not the device's fault", async () => {
    const r1 = await sendApns(key, device, { title: "a", body: "b" }, { post: answer({ status: 403, reason: "InvalidProviderToken" }), now: NOW });
    expect(r1).toMatchObject({ ok: false, deviceGone: false });
    const r2 = await sendApns(key, device, { title: "a", body: "b" }, { post: answer(new Error("ECONNRESET")), now: NOW });
    expect(r2).toEqual({ ok: false, deviceGone: false, status: null, reason: "network" });
  });

  it("BadDeviceToken on both servers: gone, with the first answer", async () => {
    const post = answer({ status: 400, reason: "BadDeviceToken" }, { status: 400, reason: "BadDeviceToken" });
    expect(await sendApns(key, device, { title: "a", body: "b" }, { post, now: NOW }))
      .toEqual({ ok: false, deviceGone: true, status: 400, reason: "BadDeviceToken" });
    expect(vi.mocked(post).mock.calls.map((c) => c[0])).toEqual(["https://api.push.apple.com", "https://api.sandbox.push.apple.com"]);
  });
});
