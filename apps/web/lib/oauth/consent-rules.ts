/**
 * Rules for the "Connect Claude to Agent Runway" page (app/oauth/consent).
 *
 * Supabase Auth's OAuth 2.1 server (Authentication > OAuth Server, with
 * dynamic client registration on) sends the browser to
 * `/oauth/consent?authorization_id=…` when an app asks to connect. Dynamic
 * registration lets ANY app register, so this page approves only requests
 * whose redirect goes back to Claude's own connector callback. Anything else
 * can only be refused. Pure: no server or browser APIs.
 */

/** Claude's OAuth callbacks for custom connectors (claude.ai, and claude.com should it move). */
export const ALLOWED_REDIRECT_URIS: readonly string[] = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

/** Holds the authorization id across a sign-in (the login page keeps only a path). */
export const AUTHORIZATION_ID_COOKIE = "ar_oauth_authorization_id";
export const AUTHORIZATION_ID_COOKIE_MAX_AGE = 10 * 60;

/** Supabase authorization ids are opaque; accept only a plain token shape. */
export function cleanAuthorizationId(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(value) ? value : null;
}

/**
 * True when the redirect is Claude's callback exactly: same scheme, host and
 * path, no port, user info or fragment. Query parameters (the code and state
 * Supabase adds) are allowed.
 */
export function isAllowedRedirect(uri: unknown): boolean {
  if (typeof uri !== "string") return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.username || u.password || u.port || u.hash) return false;
  return ALLOWED_REDIRECT_URIS.includes(`${u.protocol}//${u.host}${u.pathname}`);
}
