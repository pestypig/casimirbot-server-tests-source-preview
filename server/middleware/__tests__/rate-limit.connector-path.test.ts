import { describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import {
  createRateLimiter,
  DEFAULT_ENVIRONMENT_ACTION_CONNECTOR_RATE_LIMITS,
  isDedicatedEnvironmentConnectorApiPath,
  isDedicatedPersonalMcpSetupApiRequest,
  PERSONAL_MCP_SETUP_RATE_LIMIT,
} from "../rate-limit";

describe("dedicated environment connector rate-limit routing", () => {
  it("recognizes the mounted and absolute player-action connector paths", () => {
    expect(
      isDedicatedEnvironmentConnectorApiPath(
        "/environment-action/v1/authorities/environment_action_authority:one/heartbeat",
      ),
    ).toBe(true);
    expect(
      isDedicatedEnvironmentConnectorApiPath(
        "/api/environment-action/v1/authorities/environment_action_authority:one/requests/pending",
      ),
    ).toBe(true);
  });

  it("does not exempt browser, MCP, or unrelated environment routes", () => {
    expect(isDedicatedEnvironmentConnectorApiPath("/agi/ask")).toBe(false);
    expect(isDedicatedEnvironmentConnectorApiPath("/environment-command/v1/commands")).toBe(false);
    expect(isDedicatedEnvironmentConnectorApiPath("/environment-action/browser/control")).toBe(false);
  });

  it("keeps the authenticated connector allowance above its measured active cadence", () => {
    expect(DEFAULT_ENVIRONMENT_ACTION_CONNECTOR_RATE_LIMITS).toEqual({
      windowMs: 60_000,
      perIp: 3_600,
      perAuthority: 3_600,
    });
  });
});

describe("dedicated personal MCP setup rate-limit routing", () => {
  it("recognizes only the account refresh and signed authority check", () => {
    expect(isDedicatedPersonalMcpSetupApiRequest("/account/session", "GET")).toBe(true);
    expect(isDedicatedPersonalMcpSetupApiRequest("/api/account/session", "GET")).toBe(true);
    expect(isDedicatedPersonalMcpSetupApiRequest("/account/session/native-identity", "GET")).toBe(true);
    expect(isDedicatedPersonalMcpSetupApiRequest("/api/account/session/native-identity", "GET")).toBe(true);
    expect(isDedicatedPersonalMcpSetupApiRequest("/personal-mcp/domain-authority", "POST")).toBe(true);
    expect(isDedicatedPersonalMcpSetupApiRequest("/api/personal-mcp/domain-authority", "POST")).toBe(true);
    expect(isDedicatedPersonalMcpSetupApiRequest("/account/session", "POST")).toBe(false);
    expect(isDedicatedPersonalMcpSetupApiRequest("/account/session/native-identity", "POST")).toBe(false);
    expect(isDedicatedPersonalMcpSetupApiRequest("/personal-mcp/domain-authority", "GET")).toBe(false);
    expect(isDedicatedPersonalMcpSetupApiRequest("/account/session/other", "GET")).toBe(false);
    expect(isDedicatedPersonalMcpSetupApiRequest("/api/agi/ask", "POST")).toBe(false);
  });

  it("keeps a bounded per-route quota", () => {
    expect(PERSONAL_MCP_SETUP_RATE_LIMIT).toEqual({
      windowMs: 60_000,
      perIpPerRoute: 300,
      nativeIdentityPerIp: 3_600,
      domainAuthorityPerIp: 3_600,
    });
  });

  it("does not charge either dedicated route against the generic IP bucket", async () => {
    const app = express();
    for (const [route, method] of [
      ["/account/session", "GET"],
      ["/account/session/native-identity", "GET"],
      ["/personal-mcp/domain-authority", "POST"],
    ] as const) {
      app.use("/api", createRateLimiter({
        windowMs: 60_000,
        max: 2,
        skip: req => req.method !== method ||
          (req.path.startsWith("/api/") ? req.path.slice(4) : req.path) !== route,
      }));
    }
    app.use("/api", createRateLimiter({
      windowMs: 60_000,
      max: 1,
      skip: req => isDedicatedPersonalMcpSetupApiRequest(req.path, req.method),
    }));
    app.use("/api", (_req, res) => res.sendStatus(204));

    expect((await request(app).get("/api/account/session")).status).toBe(204);
    expect((await request(app).get("/api/account/session")).status).toBe(204);
    expect((await request(app).get("/api/account/session")).status).toBe(429);
    expect((await request(app).get("/api/account/session/native-identity")).status).toBe(204);
    expect((await request(app).get("/api/account/session/native-identity")).status).toBe(204);
    expect((await request(app).get("/api/account/session/native-identity")).status).toBe(429);
    expect((await request(app).post("/api/personal-mcp/domain-authority")).status).toBe(204);
    expect((await request(app).post("/api/personal-mcp/domain-authority")).status).toBe(204);
    expect((await request(app).post("/api/personal-mcp/domain-authority")).status).toBe(429);
    expect((await request(app).get("/api/other")).status).toBe(204);
    expect((await request(app).get("/api/other")).status).toBe(429);
  });
});
