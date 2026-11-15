import express from "express";
import request from "supertest";
import { afterEach, expect, it } from "vitest";
import { HELIX_DEVELOPER_ACCOUNT_POLICY, buildHelixAccountCapabilityPolicy } from "@shared/helix-account-session";
import { HELIX_DESKTOP_TUNNEL_TRANSITION_REQUEST_SCOPE } from "@shared/desktop-mcp-tunnel-transition";
import { HELIX_DESKTOP_MCP_ISSUER } from "../../auth/helix-desktop-mcp-identity";
import { createHelixMcpServer } from "../../mcp/helix-mcp-server";
import { SetupContractStore } from "../../services/local-supervisor/setup-contract-store";
import type { HelixAgentApiPrincipal } from "../../services/helix-agent-api/types";
import { HelixLocalSupervisorCoordinationStore } from "../../services/local-supervisor/local-supervisor-coordination";
import { createHelixMcpRouter } from "../helix-mcp";

const originalPageBudget = process.env.HELIX_MCP_TOOL_LIST_PAGE_BYTES;
afterEach(() => {
  if (originalPageBudget === undefined) delete process.env.HELIX_MCP_TOOL_LIST_PAGE_BYTES;
  else process.env.HELIX_MCP_TOOL_LIST_PAGE_BYTES = originalPageBudget;
});

const app = () => {
  const principal: HelixAgentApiPrincipal = {
    tenantId: "pagination-tenant", accountProfileId: "pagination-profile",
    issuer: "test", subjectId: "pagination-subject", accountType: "developer",
    scopes: new Set(["helix.rooms.read"]), tokenExpiresAt: null,
    accountContext: { session_id: null, profile_id: "pagination-profile",
      trusted_account_session: false, account_session: null,
      account_policy: HELIX_DEVELOPER_ACCOUNT_POLICY },
  };
  const server = express();
  server.use("/mcp", createHelixMcpRouter({ authenticate: async () => principal,
    localSupervisorCoordinationStore: new HelixLocalSupervisorCoordinationStore("pagination-service"),
    rateLimit: false, enforceTransportSecurity: false }));
  return server;
};

const list = async (server: express.Express, cursor?: string) => request(server)
  .post("/mcp")
  .set("Accept", "application/json, text/event-stream")
  .set("MCP-Protocol-Version", "2025-06-18")
  .send({ jsonrpc: "2.0", id: 1, method: "tools/list",
    params: cursor ? { cursor } : {} });

it("pages the installed full tool catalog without dropping tools or scope metadata", async () => {
  const server = app();
  delete process.env.HELIX_MCP_TOOL_LIST_PAGE_BYTES;
  const unpaged = await list(server);
  expect(unpaged.status).toBe(200);
  const expected = unpaged.body.result.tools.map((tool: { name: string }) => tool.name);
  expect(expected.length).toBeGreaterThan(100);
  const invalidDescriptors = unpaged.body.result.tools.flatMap((tool: {
    name: string; description?: unknown; inputSchema?: { type?: unknown };
    outputSchema?: { type?: unknown };
  }) => {
    const issues: string[] = [];
    if (typeof tool.description !== "string" || !tool.description.trim()) issues.push("description");
    if (tool.inputSchema?.type !== "object") issues.push("inputSchema.root");
    if (tool.outputSchema && tool.outputSchema.type !== "object") issues.push("outputSchema.root");
    return issues.map(issue => `${tool.name}:${issue}`);
  });
  expect(invalidDescriptors).toEqual([]);
  const byName = new Map<string, { inputSchema: unknown; outputSchema?: unknown }>(
    unpaged.body.result.tools.map((tool: { name: string; inputSchema: unknown; outputSchema?: unknown }) => [tool.name, tool]),
  );
  const largeReview = byName.get("helix_civilization_mapped_path_option_review");
  expect(largeReview?.inputSchema).toBeDefined();
  expect(largeReview?.outputSchema).toEqual({ type: "object", additionalProperties: true });
  expect(Buffer.byteLength(JSON.stringify(unpaged.body.result))).toBeLessThan(1_200_000);

  process.env.HELIX_MCP_TOOL_LIST_PAGE_BYTES = "240000";
  const firstPage = await list(server);
  const firstPageNames = firstPage.body.result.tools.map((tool: { name: string }) => tool.name);
  expect(firstPageNames).toContain("helix_agent_setup_resume_exact_task");
  expect(firstPageNames).toContain("helix_agent_setup_procedure");
  const received: string[] = [];
  let cursor: string | undefined;
  let pageCount = 0;
  do {
    const response = await list(server, cursor);
    expect(response.status).toBe(200);
    expect(response.body.error).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(response.body))).toBeLessThan(241000);
    const tools = response.body.result.tools as Array<{
      name: string; securitySchemes?: unknown; _meta?: { securitySchemes?: unknown };
    }>;
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool.securitySchemes, tool.name).toEqual(tool._meta?.securitySchemes);
      received.push(tool.name);
    }
    cursor = response.body.result.nextCursor;
    pageCount += 1;
    expect(pageCount).toBeLessThan(32);
  } while (cursor);
  expect(pageCount).toBeGreaterThan(1);
  expect(received).toEqual(expected);
  expect(new Set(received).size).toBe(received.length);

  const invalid = await list(server, "catalog:0000000000000000:1");
  expect(invalid.body.error?.code).toBe(-32602);
});

it("advertises setup-contract entry points through the restricted HTTP route", async () => {
  process.env.HELIX_MCP_TOOL_LIST_PAGE_BYTES = "240000";
  const now = new Date().toISOString();
  const policy = buildHelixAccountCapabilityPolicy("developer");
  const profile = { profile_id: "profile:http-contract", display_name: "Owner", email: null,
    auth_mode: "web_auth" as const, account_type: "developer" as const,
    provider: "external_oauth" as const, provider_alias: "test",
    provider_subject: "profile:http-contract", picture_url: null,
    created_at: now, updated_at: now };
  const session = { schema: "helix.account_session.v1" as const,
    session_id: "account_session:http-contract", profile, account_policy: policy,
    status: "active" as const, memory_scope: "profile" as const,
    created_at: now, updated_at: now };
  const principal: HelixAgentApiPrincipal = {
    tenantId: "desktop:test", issuer: HELIX_DESKTOP_MCP_ISSUER,
    subjectId: profile.profile_id, accountProfileId: profile.profile_id,
    accountType: "developer", trustedDeveloperProfile: true,
    mcpClientRef: `mcp_client:native_desktop:${"a".repeat(64)}`,
    oauthClientRef: null,
    scopes: new Set([HELIX_DESKTOP_TUNNEL_TRANSITION_REQUEST_SCOPE]),
    tokenExpiresAt: null,
    accountContext: { session_id: session.session_id, profile_id: profile.profile_id,
      trusted_account_session: true, account_session: session, account_policy: policy },
  };
  const server = express();
  server.use("/mcp", createHelixMcpRouter({
    authenticate: async () => principal,
    createServer: dependencies => createHelixMcpServer({
      ...dependencies, surface: "local_supervisor_coordination",
    }),
    localSupervisorCoordinationStore: new HelixLocalSupervisorCoordinationStore("http-contract"),
    setupContractStore: new SetupContractStore(),
    setupContractEnabled: true, setupContractDeviceRef: "desktop_device_test",
    setupContractExecutableSha256: "b".repeat(64),
    setupContractPackageSha256: "c".repeat(64),
    rateLimit: false, enforceTransportSecurity: false,
  }));
  const first = await list(server);
  expect(first.status).toBe(200);
  const tools = first.body.result.tools as Array<{
    name: string; securitySchemes?: unknown; _meta?: { securitySchemes?: unknown };
  }>;
  expect(tools.slice(0, 4).map(tool => tool.name)).toEqual([
    "helix_setup_contract_bootstrap_status",
    "helix_local_supervisor_presence_update",
    "helix_setup_contract_propose",
    "helix_setup_contract_inspect",
  ]);
  expect(tools[0].securitySchemes).toEqual(tools[0]._meta?.securitySchemes);
  expect(tools.length).toBeGreaterThan(4);
  expect(Buffer.byteLength(JSON.stringify(first.body))).toBeLessThan(240_000);
});
