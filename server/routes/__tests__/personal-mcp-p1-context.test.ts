import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { HELIX_ACCOUNT_SESSION_SCHEMA,
  buildHelixAccountCapabilityPolicy,
  type HelixAccountSession } from "@shared/helix-account-session";
import { CASIMIR_DESKTOP_SESSION_HEADER } from
  "../../security/desktop-session";
import { createPersonalMcpP1ContextRouter,
  createPersonalMcpP1ContextRouterFromEnvironment } from
  "../personal-mcp-p1-context";
import { createPersonalMcpP1NativeContextReader,
  createPersonalMcpP1NativeDeviceSync } from
  "../../../apps/desktop/src/personal-mcp-p1-native-context";
import { desktopPersonalMcpInstallationId } from
  "../../../apps/desktop/src/device-identity";

const deviceId = "desktop_device_AAAAAAAAAAAAAAAAAAAAAA";
const epoch = "e".repeat(43);
const secret = "s".repeat(43);
const session: HelixAccountSession = {
  schema: HELIX_ACCOUNT_SESSION_SCHEMA,
  session_id: "account_session:01234567-89ab-4cde-8fab-0123456789ab",
  profile: {
    profile_id: "auth0:owner", display_name: "Owner",
    auth_mode: "web_auth", account_type: "user",
    provider: "external_oauth", provider_subject: "auth0|owner",
    email_verified_at: "2026-10-14T11:00:00.000Z",
    created_at: "2026-10-14T11:00:00.000Z",
    updated_at: "2026-10-14T11:00:00.000Z",
  },
  account_policy: buildHelixAccountCapabilityPolicy("user"),
  status: "active", memory_scope: "profile",
  created_at: "2026-10-14T11:00:00.000Z",
  updated_at: "2026-10-14T11:00:00.000Z",
  expires_at: "2030-10-14T12:00:00.000Z",
};
const account = {
  profileId: session.profile.profile_id, auth0Subject: "auth0|owner",
  identityBindingRevision: 4, provider: "auth0" as const,
  accountType: "user" as const, emailVerified: true as const,
};
const device = { status: "active" as const, recoveryGeneration: 3 };
const path = "/api/account/personal-mcp/p1-context";
const syncPath = `${path}/device-sync`;
const authority = {
  profileId: account.profileId, auth0Subject: account.auth0Subject,
  installationId: desktopPersonalMcpInstallationId(deviceId), deviceId,
  accountType: "user" as const, emailVerified: true,
  accountDeleted: false, installationStatus: "active" as const,
  factorStatus: "active" as const,
  accountIdentityBindingRevision: 4, factorIdentityBindingRevision: 4,
  recoveryGeneration: 3, factorGeneration: 1,
};

function fixture(input: Readonly<{
  resolveSession?: () => Promise<HelixAccountSession | null>;
  inspectAccount?: () => Promise<typeof account | null>;
  inspectDevice?: () => Promise<typeof device | null>;
  readDomainAuthority?: () => Promise<typeof authority>;
}> = {}) {
  const inspectAccount = vi.fn(input.inspectAccount ?? (async () => account));
  const inspectDevice = vi.fn(input.inspectDevice ?? (async () => device));
  const readDomainAuthority = vi.fn(input.readDomainAuthority ??
    (async () => authority));
  const syncDevice = vi.fn(async () => undefined);
  const app = express();
  app.use("/api/account/personal-mcp", createPersonalMcpP1ContextRouter({
    enabled: true, deviceId, serviceEpoch: epoch,
    desktopSession: { enabled: true, secret,
      headerName: CASIMIR_DESKTOP_SESSION_HEADER },
    resolveSession: input.resolveSession ??
      (async id => id === session.session_id ? session : null),
    inspectAccount, inspectDevice, readDomainAuthority, syncDevice,
    now: () => new Date("2026-10-14T12:00:00.000Z"),
  }));
  return { app, inspectAccount, inspectDevice,
    readDomainAuthority, syncDevice };
}

function authorized(call: ReturnType<typeof request>) {
  return call.get(path).set(CASIMIR_DESKTOP_SESSION_HEADER, secret)
    .set("Cookie", `helix_session=${session.session_id}`);
}

describe("private current native P1 account/device context", () => {
  it("syncs a fresh local device only after current signed domain authority", async () => {
    const f = fixture({ inspectDevice: async () => null });
    await authorized(request(f.app)).expect(403);
    await request(f.app).post(syncPath)
      .set(CASIMIR_DESKTOP_SESSION_HEADER, secret)
      .set("Cookie", `helix_session=${session.session_id}`).expect(200);
    expect(f.syncDevice).toHaveBeenCalledWith({
      sessionId: session.session_id, profileId: account.profileId,
      deviceId, recoveryGeneration: 3,
    });
    expect(f.readDomainAuthority).toHaveBeenCalledTimes(1);
  });

  it("denies device sync without current owner, approval, or desktop secret", async () => {
    const f = fixture();
    await request(f.app).post(syncPath)
      .set("Cookie", `helix_session=${session.session_id}`).expect(401);
    await request(f.app).post(syncPath)
      .set(CASIMIR_DESKTOP_SESSION_HEADER, secret).expect(403);
    expect(f.syncDevice).not.toHaveBeenCalled();
    for (const changed of [
      { ...authority, installationStatus: "revoked" as const },
      { ...authority, factorStatus: "revoked" as const },
      { ...authority, profileId: "auth0:other" },
      { ...authority, auth0Subject: "auth0|other" },
      { ...authority, accountIdentityBindingRevision: 5 },
    ]) {
      const denied = fixture({ readDomainAuthority: async () => changed });
      await request(denied.app).post(syncPath)
        .set(CASIMIR_DESKTOP_SESSION_HEADER, secret)
        .set("Cookie", `helix_session=${session.session_id}`).expect(403);
      expect(denied.syncDevice).not.toHaveBeenCalled();
    }
  });

  it("syncs the same approved installation when native and website revisions differ", async () => {
    const f = fixture({ readDomainAuthority: async () => ({
      ...authority, accountIdentityBindingRevision: 0,
      factorIdentityBindingRevision: 0,
    }) });
    await request(f.app).post(syncPath)
      .set(CASIMIR_DESKTOP_SESSION_HEADER, secret)
      .set("Cookie", `helix_session=${session.session_id}`).expect(200);
    expect(f.syncDevice).toHaveBeenCalledOnce();
    await authorized(request(f.app)).expect(({ body }) => {
      expect(body.identity_binding_revision).toBe(account.identityBindingRevision);
    });
  });

  it("is absent by default and fails closed without desktop configuration", async () => {
    const app = express();
    app.use("/api/account/personal-mcp",
      createPersonalMcpP1ContextRouterFromEnvironment({}));
    await request(app).get(path).expect(404);
    expect(() => createPersonalMcpP1ContextRouterFromEnvironment({
      CASIMIR_PERSONAL_MCP_P1_CONTEXT: "1", CASIMIR_DESKTOP_HOST: "0",
    })).toThrow("personal_mcp_p1_context_trust_required");
  });

  it("returns current verified owner, active device revisions and child epoch", async () => {
    const f = fixture();
    const result = await authorized(request(f.app)).expect(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.body).toEqual({ ok: true,
      profile_id: session.profile.profile_id,
      session_id: session.session_id, auth0_subject: "auth0|owner",
      device_id: deviceId, service_epoch: epoch,
      recovery_generation: 3, identity_binding_revision: 4 });
    expect(f.inspectAccount).toHaveBeenCalledWith(session.profile.profile_id);
    expect(f.inspectDevice).toHaveBeenCalledWith({
      profileId: session.profile.profile_id, deviceId });
  });

  it("keeps an ordinary owner valid while a temporary local developer lease is active", async () => {
    const leased = { ...session,
      account_policy: buildHelixAccountCapabilityPolicy("developer") };
    const f = fixture({ resolveSession: async () => leased });
    await authorized(request(f.app)).expect(200);
    const developerProfile = { ...leased,
      profile: { ...leased.profile, account_type: "developer" as const } };
    const denied = fixture({ resolveSession: async () => developerProfile });
    await authorized(request(denied.app)).expect(403);
  });

  it("serves the native reader over the exact authenticated localhost route", async () => {
    const f = fixture();
    const server = f.app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>(resolve => server.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test_bind_failed");
      const read = createPersonalMcpP1NativeContextReader({
        serviceOrigin: `http://127.0.0.1:${address.port}`,
        desktopSecret: secret,
        profileId: session.profile.profile_id,
        sessionId: session.session_id,
        auth0Subject: session.profile.provider_subject!,
        installationId: "desktop_install_0123456789abcdef0123456789abcdef",
        deviceId, serviceEpoch: epoch,
      });
      await createPersonalMcpP1NativeDeviceSync({
        serviceOrigin: `http://127.0.0.1:${address.port}`,
        desktopSecret: secret, sessionId: session.session_id,
      })();
      expect(f.syncDevice).toHaveBeenCalledTimes(1);
      expect(await read()).toMatchObject({
        profileId: session.profile.profile_id,
        sessionId: session.session_id,
        recoveryGeneration: 3, identityBindingRevision: 4,
      });
    } finally {
      await new Promise<void>(resolve => {
        server.close(() => resolve()); server.closeAllConnections();
      });
    }
  });

  it("denies a missing desktop secret, session, changed owner or device", async () => {
    const f = fixture();
    await request(f.app).get(path).set("Cookie",
      `helix_session=${session.session_id}`).expect(401);
    await request(f.app).get(path).set(CASIMIR_DESKTOP_SESSION_HEADER,
      secret).expect(403);
    for (const invalid of [
      { ...session, status: "signed_out" },
      { ...session, expires_at: null },
      { ...session, profile: { ...session.profile, email_verified_at: null } },
      { ...session, profile: { ...session.profile, account_type: "developer" as const } },
    ]) {
      const denied = fixture({ resolveSession: async () =>
        invalid as HelixAccountSession });
      await authorized(request(denied.app)).expect(403);
      expect(denied.inspectAccount).not.toHaveBeenCalled();
    }
    const wrongOwner = fixture({ inspectAccount: async () => ({ ...account,
      auth0Subject: "auth0|other" }) });
    await authorized(request(wrongOwner.app)).expect(403);
    const revoked = fixture({ inspectDevice: async () => ({ ...device,
      status: "revoked" as "active" }) });
    await authorized(request(revoked.app)).expect(403);
    const unavailable = fixture({ inspectAccount: async () => {
      throw new Error("database_unavailable");
    } });
    await authorized(request(unavailable.app)).expect(403);
  });
});
