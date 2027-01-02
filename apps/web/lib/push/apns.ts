/**
 * Push notifications to the Agent Runway iPhone app, sent straight to Apple
 * (APNs). Expo's push service would need an Expo account; Apple's needs only
 * the developer account Andrew already has.
 *
 * The server signs a short-lived token with the APNs key from the Apple
 * developer account (Certificates, Identifiers & Profiles > Keys). Two
 * environment variables hold it:
 *   APNS_KEY_ID       the key's 10-character id
 *   APNS_PRIVATE_KEY  the .p8 file's contents (newlines, or \n escapes)
 * Without both, push is off and alerts stay on the Outlook calendar.
 *
 * TestFlight and App Store builds use Apple's production server; a build
 * installed straight from Xcode uses the sandbox. A device's token only works
 * on its own server, so a token the production server calls bad is tried
 * once on the sandbox before it is given up.
 *
 * Logs carry status codes and Apple's reason only, never a token or the text.
 */
import { createSign } from "node:crypto";
import http2 from "node:http2";

/** The Apple developer team (Andrew Shaw, Individual). Not a secret. */
export const APNS_TEAM_ID = "7VU52VB4FP";
/** The phone app's bundle id: APNs only delivers to the app it names. */
export const APNS_TOPIC = "com.agentrunway.app";

export type ApnsEnvironment = "production" | "development";

const HOSTS: Record<ApnsEnvironment, string> = {
  production: "https://api.push.apple.com",
  development: "https://api.sandbox.push.apple.com",
};
/** Apple accepts a signing token for an hour; a new one is made well before. */
const JWT_TTL_MS = 50 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const TITLE_MAX = 120;
const BODY_MAX = 400;

export interface ApnsMessage {
  title: string;
  body: string;
  /** Opened when the notification is tapped: a web link, sms: or ms-outlook: link. */
  url?: string;
  /** Apple shows only the newest notification with the same id. */
  collapseId?: string;
  /**
   * A showing just confirmed by email. Also wakes the app so the phone has
   * the showing before he drives to it (modules/drive-tracker).
   */
  showing?: { id: string; address: string; startsAt: string; endsAt: string };
}

export type ApnsResult =
  | { ok: true; environment: ApnsEnvironment }
  /**
   * deviceGone: the token will never work again (uninstalled, or not this
   * app); the device should be switched off. Otherwise the failure is Apple's
   * or ours (network, throttling, a key problem) and a later try may work.
   */
  | { ok: false; deviceGone: boolean; status: number | null; reason: string };

export interface ApnsKey {
  keyId: string;
  privateKey: string;
}

/** The key from the environment, or null when push is not set up. */
export function apnsKeyFromEnv(env: NodeJS.ProcessEnv = process.env): ApnsKey | null {
  const keyId = env.APNS_KEY_ID?.trim();
  const raw = env.APNS_PRIVATE_KEY?.trim();
  if (!keyId || !raw) return null;
  return { keyId, privateKey: raw.includes("\\n") ? raw.replace(/\\n/g, "\n") : raw };
}

const base64url = (input: Buffer | string) => Buffer.from(input).toString("base64url");

/** An ES256 provider token for APNs (header kid, claims iss + iat). */
export function signApnsJwt(key: ApnsKey, now: Date): string {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: key.keyId }));
  const claims = base64url(JSON.stringify({ iss: APNS_TEAM_ID, iat: Math.floor(now.getTime() / 1000) }));
  const signer = createSign("SHA256");
  signer.update(`${header}.${claims}`);
  const signature = signer.sign({ key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return `${header}.${claims}.${base64url(signature)}`;
}

let cached: { keyId: string; jwt: string; madeAt: number } | null = null;

function providerToken(key: ApnsKey, now: Date): string {
  if (cached && cached.keyId === key.keyId && now.getTime() - cached.madeAt < JWT_TTL_MS) return cached.jwt;
  const jwt = signApnsJwt(key, now);
  cached = { keyId: key.keyId, jwt, madeAt: now.getTime() };
  return jwt;
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/**
 * The JSON Apple receives. The phone app (expo-notifications) reads a remote
 * notification's data from its top-level "body" object, so the link goes there.
 */
export function apnsPayload(message: ApnsMessage): string {
  return JSON.stringify({
    aps: {
      alert: { title: clip(message.title, TITLE_MAX), body: clip(message.body, BODY_MAX) },
      sound: "default",
      ...(message.showing ? { "content-available": 1 } : {}),
    },
    ...(message.showing ? { showing: message.showing } : {}),
    ...(message.url ? { body: { url: message.url } } : {}),
  });
}

export interface ApnsHttpResponse {
  status: number;
  body: string;
}

/** One HTTP/2 POST to Apple. Rejects on a network error or timeout. */
export type ApnsPost = (
  origin: string,
  path: string,
  headers: Record<string, string>,
  body: string,
) => Promise<ApnsHttpResponse>;

export const http2Post: ApnsPost = (origin, path, headers, body) =>
  new Promise((resolve, reject) => {
    const session = http2.connect(origin);
    const done = (fn: () => void) => {
      clearTimeout(timer);
      session.close();
      fn();
    };
    const timer = setTimeout(() => {
      session.destroy();
      reject(Object.assign(new Error("APNs timed out"), { status: "timeout" }));
    }, REQUEST_TIMEOUT_MS);
    session.on("error", (err) => done(() => reject(err)));
    const req = session.request({ ":method": "POST", ":path": path, ...headers });
    let status = 0;
    let text = "";
    req.setEncoding("utf8");
    req.on("response", (h) => {
      status = Number(h[":status"] ?? 0);
    });
    req.on("data", (chunk: string) => {
      text += chunk;
    });
    req.on("end", () => done(() => resolve({ status, body: text })));
    req.on("error", (err) => done(() => reject(err)));
    req.end(body);
  });

function reasonOf(body: string): string {
  try {
    const r = (JSON.parse(body) as { reason?: unknown }).reason;
    return typeof r === "string" ? r : "unknown";
  } catch {
    return "unknown";
  }
}

/** A token that is no good on this server, now or ever. */
const GONE_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);

async function sendOnce(
  key: ApnsKey,
  token: string,
  environment: ApnsEnvironment,
  message: ApnsMessage,
  post: ApnsPost,
  now: Date,
): Promise<ApnsResult> {
  const headers: Record<string, string> = {
    authorization: `bearer ${providerToken(key, now)}`,
    "apns-topic": APNS_TOPIC,
    "apns-push-type": "alert",
    "apns-priority": "10",
    // Kept for a day if the phone is off; after that it is out of date.
    "apns-expiration": String(Math.floor(now.getTime() / 1000) + 24 * 60 * 60),
    "content-type": "application/json",
  };
  if (message.collapseId) headers["apns-collapse-id"] = message.collapseId.slice(0, 64);
  let res: ApnsHttpResponse;
  try {
    res = await post(HOSTS[environment], `/3/device/${token}`, headers, apnsPayload(message));
  } catch (err) {
    const s = (err as { status?: unknown } | null)?.status;
    return { ok: false, deviceGone: false, status: null, reason: typeof s === "string" ? s : "network" };
  }
  if (res.status === 200) return { ok: true, environment };
  const reason = reasonOf(res.body);
  return { ok: false, deviceGone: res.status === 410 || GONE_REASONS.has(reason), status: res.status, reason };
}

/**
 * Send one notification to one device. A production token Apple calls bad is
 * tried once on the sandbox (a build from Xcode); the result's environment
 * says which server took it, so the device can be remembered there.
 */
export async function sendApns(
  key: ApnsKey,
  device: { token: string; environment: ApnsEnvironment },
  message: ApnsMessage,
  opts: { post?: ApnsPost; now?: Date } = {},
): Promise<ApnsResult> {
  const post = opts.post ?? http2Post;
  const now = opts.now ?? new Date();
  const first = await sendOnce(key, device.token, device.environment, message, post, now);
  if (first.ok || !first.deviceGone || first.reason !== "BadDeviceToken") return first;
  const other: ApnsEnvironment = device.environment === "production" ? "development" : "production";
  const second = await sendOnce(key, device.token, other, message, post, now);
  return second.ok ? second : first;
}

/** For tests: forget the cached signing token. */
export function resetApnsTokenCache(): void {
  cached = null;
}
