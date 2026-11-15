import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import vm from "node:vm";
import { discordLinkRouter } from "../routes/discord-link";

describe("Discord account link page", () => {
  afterEach(() => vi.unstubAllEnvs());
  const app = express().use(discordLinkRouter);

  it("renders an issued link-code shape", async () => {
    const response = await request(app).get("/link-discord?code=abCD2345").expect(200);
    expect(response.text).toContain("Code: <code>ABCD2345</code>");
    expect(response.text).toContain('const code = "ABCD2345";');
    const script = response.text.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    expect(() => new vm.Script(script!)).not.toThrow();
  });

  it("rejects script markup in the link-code query", async () => {
    const response = await request(app)
      .get("/link-discord")
      .query({ code: '</script><script>alert(1)</script>' })
      .expect(400);
    expect(response.text).not.toContain("alert(1)");
    expect(response.text).toContain('const code = "";');
  });
  it("leaves remembered linking unchecked and disabled until the current website account is displayed", async () => {
    vi.stubEnv("CASIMIR_DISCORD_AGENT_TASKS_ENABLED", "1"); vi.stubEnv("CASIMIR_DISCORD_REMEMBERED_LINKS_ENABLED", "1");
    vi.stubEnv("DATABASE_URL", "postgresql://127.0.0.1/source-only"); vi.stubEnv("CASIMIR_DESKTOP_HOST", "0");
    const response = await request(app).get("/link-discord?code=ABCD2345").expect(200);
    expect(response.text).toContain('id="remember" type="checkbox" disabled'); expect(response.text).not.toContain('type="checkbox" checked');
    expect(response.text).toContain("expected_owner_profile_ref: rememberedOwner"); expect(response.headers["cache-control"]).toBe("no-store");
    expect(() => new vm.Script(response.text.match(/<script>([\s\S]*?)<\/script>/)![1])).not.toThrow();
  });
});
