/**
 * The MCP server's OAuth discovery (claude.ai custom connectors, Claude Duet)
 * and protocol-version negotiation. Pure modules; no network.
 */
import { describe, expect, it } from "vitest";
import {
  authorizationServerUrl,
  isMetadataPath,
  metadataUrl,
  protectedResourceMetadata,
  resourceUrl,
  wwwAuthenticate,
} from "../../../supabase/functions/mcp-server/auth-metadata";
import {
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  handleRpcMessage,
  negotiateProtocolVersion,
  type UsageLogger,
} from "../../../supabase/functions/mcp-server/protocol";

const URL_ = "https://wlxkvnbncfzkmxzexgxt.supabase.co";

describe("protected-resource metadata", () => {
  it("names the MCP server as the resource and Supabase Auth as the authorization server", () => {
    expect(resourceUrl(URL_)).toBe("https://wlxkvnbncfzkmxzexgxt.supabase.co/functions/v1/mcp-server");
    expect(resourceUrl(`${URL_}/`)).toBe(resourceUrl(URL_));
    expect(authorizationServerUrl(URL_)).toBe("https://wlxkvnbncfzkmxzexgxt.supabase.co/auth/v1");
    expect(protectedResourceMetadata(URL_)).toMatchObject({
      resource: resourceUrl(URL_),
      authorization_servers: [authorizationServerUrl(URL_)],
      bearer_methods_supported: ["header"],
    });
  });

  it("is served under the resource's own path, whatever prefix the runtime gives the request", () => {
    expect(metadataUrl(URL_)).toBe(`${resourceUrl(URL_)}/.well-known/oauth-protected-resource`);
    for (const p of ["/functions/v1/mcp-server/.well-known/oauth-protected-resource", "/mcp-server/.well-known/oauth-protected-resource/"]) {
      expect(isMetadataPath(p), p).toBe(true);
    }
    for (const p of ["/functions/v1/mcp-server", "/mcp-server/", "/mcp-server/.well-known/oauth-authorization-server"]) {
      expect(isMetadataPath(p), p).toBe(false);
    }
  });

  it("every 401 points at the metadata (RFC 9728), with invalid_token for a bad token", () => {
    expect(wwwAuthenticate(URL_)).toBe(`Bearer resource_metadata="${metadataUrl(URL_)}"`);
    expect(wwwAuthenticate(URL_, "invalid_token")).toBe(`Bearer resource_metadata="${metadataUrl(URL_)}", error="invalid_token"`);
  });
});

describe("protocol version negotiation", () => {
  it("answers the client's version when supported, the newest when not, 2024-11-05 when none is sent", () => {
    for (const v of SUPPORTED_PROTOCOL_VERSIONS) expect(negotiateProtocolVersion({ protocolVersion: v })).toBe(v);
    expect(negotiateProtocolVersion({ protocolVersion: "2099-01-01" })).toBe("2025-11-25");
    expect(negotiateProtocolVersion({ protocolVersion: "" })).toBe(PROTOCOL_VERSION);
    expect(negotiateProtocolVersion(undefined)).toBe("2024-11-05");
    expect(negotiateProtocolVersion({ protocolVersion: 20250618 })).toBe("2024-11-05");
  });

  it("initialize echoes a modern client's version", async () => {
    const logger = { from: () => ({ insert: () => ({ then: () => undefined }) }) } as unknown as UsageLogger;
    const out = await handleRpcMessage(
      { jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-ai", version: "1" } } },
      [],
      logger,
      "user-1",
    );
    expect(out.kind).toBe("response");
    if (out.kind === "response") expect((out.body.result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");
  });
});
