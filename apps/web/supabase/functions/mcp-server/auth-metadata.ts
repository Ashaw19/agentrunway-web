/**
 * OAuth discovery for the MCP server (pure: no Deno globals, testable in node).
 *
 * claude.ai custom connectors (and Claude Duet through them) sign in with
 * OAuth 2.1. Supabase Auth's OAuth server is the authorization server: it
 * issues ordinary Supabase user JWTs, which index.ts already checks with
 * auth.getUser() and RLS. This server is the protected resource. It answers
 * an unauthenticated call with 401 and a WWW-Authenticate header naming its
 * protected-resource metadata, served at `<resource>/.well-known/oauth-protected-resource`
 * (RFC 9728), which names Supabase Auth as the authorization server.
 */

export const METADATA_SUFFIX = "/.well-known/oauth-protected-resource";

/** The MCP server's public URL: the resource Claude connects to. */
export function resourceUrl(supabaseUrl: string): string {
  return `${supabaseUrl.replace(/\/+$/, "")}/functions/v1/mcp-server`;
}

/** Supabase Auth's issuer: the authorization server. */
export function authorizationServerUrl(supabaseUrl: string): string {
  return `${supabaseUrl.replace(/\/+$/, "")}/auth/v1`;
}

export function metadataUrl(supabaseUrl: string): string {
  return `${resourceUrl(supabaseUrl)}${METADATA_SUFFIX}`;
}

/** True when the request path asks for the protected-resource metadata. */
export function isMetadataPath(pathname: string): boolean {
  return pathname.replace(/\/+$/, "").endsWith(METADATA_SUFFIX);
}

/** RFC 9728 protected-resource metadata. */
export function protectedResourceMetadata(supabaseUrl: string): Record<string, unknown> {
  return {
    resource: resourceUrl(supabaseUrl),
    authorization_servers: [authorizationServerUrl(supabaseUrl)],
    bearer_methods_supported: ["header"],
    scopes_supported: ["openid", "email", "profile"],
    resource_name: "Agent Runway",
    resource_documentation: "https://agentrunway.ca/mcp",
  };
}

/** The WWW-Authenticate value on every 401, so a client can find how to sign in. */
export function wwwAuthenticate(supabaseUrl: string, error?: "invalid_token"): string {
  const parts = [`resource_metadata="${metadataUrl(supabaseUrl)}"`];
  if (error) parts.push(`error="${error}"`);
  return `Bearer ${parts.join(", ")}`;
}
