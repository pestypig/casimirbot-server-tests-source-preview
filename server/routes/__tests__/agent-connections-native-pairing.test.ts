import crypto from "node:crypto";
import express from "express";
import request from "supertest";
import { newDb } from "pg-mem";
import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { migration087 } from "../../db/migrations/087_pairing_ledger";
import { migration088 } from "../../db/migrations/088_pairing_destinations";
import { migration089 } from "../../db/migrations/089_pairing_destination_identity";
import { PairingLedgerRepository } from "../../services/local-supervisor/pairing-ledger-repository";
import { PairingDestinationRegistrationStore } from "../../services/local-supervisor/pairing-destination-registration";
import { PairingTransitionService } from "../../services/local-supervisor/pairing-transition-service";
import { DurableReasoningBindingAccess } from "../../services/local-supervisor/durable-reasoning-binding-access";
import { ephemeralPairingVault } from "../../services/local-supervisor/__tests__/pairing-vault-fixture";
import { HelixReasoningTaskBindingStore } from "../../services/local-supervisor/reasoning-task-binding-store";
import { SetupContractStore } from "../../services/local-supervisor/setup-contract-store";
import { createAgentConnectionsRouter } from "../agent-connections";
let fixturePool: Pool;
vi.mock("../../db/client", async importOriginal => ({
  ...await importOriginal<typeof import("../../db/client")>(),
  ensureDatabase: async () => {}, getPool: () => fixturePool,
}));
const nativeIssuer = "urn:casimirbot:desktop-session";
const owner = "fixture-native-owner";
const browserSession = "account_session:fixture-browser";
const delegatedSession = "account_session:fixture-delegated";
const device = "desktop_device_abcdefghijklmnopqrstuv";
const opaque = (prefix: string, value: string) => `${prefix}:${crypto.createHash("sha256").update(value).digest("hex")}`;
const actor = { issuer: opaque("issuer", nativeIssuer), profileId: owner,
  installationId: opaque("installation", device),
  clientId: opaque("mcp_client:native_desktop", `${device}\n${owner}\n${delegatedSession}`), taskId: "fixture-native-task" };
afterEach(async () => { await fixturePool?.end(); vi.unstubAllEnvs(); });

async function harness(destination = actor, setupContractStore?: SetupContractStore,
  accountType: "developer" | "user" = "developer") {
  fixturePool = new (newDb().adapters.createPg().Pool)();
  await fixturePool.query("CREATE TABLE helix_accounts(profile_id text PRIMARY KEY)");
  await fixturePool.query("INSERT INTO helix_accounts VALUES ($1)", [owner]);
  const client = await fixturePool.connect();
  try { for (const migration of [migration087, migration088, migration089]) await migration.run(client, { enablePgvector: false }); }
  finally { client.release(); }
  await fixturePool.query(`CREATE TABLE helix_agent_runs(run_id text,tenant_id text,issuer text,subject_id text,
    account_profile_id text,lifecycle_status text,expires_at timestamptz,cancelled_at timestamptz,
    completed_at timestamptz,steps_used integer,max_steps integer)`);
  await fixturePool.query(`CREATE TABLE helix_agent_run_room_bindings(run_id text,tenant_id text,issuer text,
    subject_id text,account_profile_id text,status text,room_id text,participant_id_at_bind text)`);
  await fixturePool.query("INSERT INTO helix_agent_runs VALUES ('fixture-run','fixture-tenant',$1,'fixture-subject',$2,'waiting','2099-01-01',NULL,NULL,0,10)", [nativeIssuer, owner]);
  await fixturePool.query("INSERT INTO helix_agent_run_room_bindings VALUES ('fixture-run','fixture-tenant',$1,'fixture-subject',$2,'active','fixture-room','fixture-participant')", [nativeIssuer, owner]);
  vi.stubEnv("HELIX_DESKTOP_DEVICE_ID", device);
  const vault = ephemeralPairingVault();
  const repository = new PairingLedgerRepository(fixturePool, vault, async () => {});
  const registrations = new PairingDestinationRegistrationStore(fixturePool, async () => {}, () => new Date(), vault);
  const registration = await registrations.registerAuthenticated(destination, { requestId: "fixture-native-registration", durationSeconds: 900 });
  const link = { binding_ref: "fixture-link", issuer: "https://external.example/", status: "active" };
  const listBindings = vi.fn(async () => ({ schema: "helix.agent_account_bindings.v1", oauth_ready: true, bindings: [link] }));
  const resolveSession = vi.fn(async (id?: string | null) => [browserSession, delegatedSession].includes(id ?? "")
    ? { session_id: id!, profile: { profile_id: owner },
      account_policy: { account_type: accountType } } : null);
  const trust = vi.fn(async () => ({ trusted: true, delegated_account_session_id: delegatedSession }));
  const personalTrust = vi.fn(async () => true);
  const personalContractOwner = vi.fn(async () => ({ profileRef: owner,
    accountSessionId: opaque("personal_mcp_grant", "fixture-grant"),
    deviceRef: device, mcpClientRef: destination.clientId }));
  const presence = { serviceInstanceRef: "fixture-service", listPresence: () => [] };
  const runtimeStore = new HelixReasoningTaskBindingStore(presence);
  const app = express();
  app.use("/api/account", createAgentConnectionsRouter({ coordinationStore: presence,
    reasoningBindingStore: runtimeStore,
    bindingStore: { listBindings } as never, resolveSession,
    destinationRegistrationStore: registrations, pairingLedgerRepository: repository,
    ...(setupContractStore ? { setupContractPairing: { enabled: true,
      store: setupContractStore, deviceRef: device,
      executableSha256: "a".repeat(64), packageSha256: "b".repeat(64),
      readPersonalOwner: personalContractOwner },
      missionAccountStatus: async () => ({ session: { session_id: browserSession,
        profile: { profile_id: owner } },
        account_policy: { account_type: accountType } }) as never } : {}),
    readPairingDeviceTrust: trust as never,
    readPersonalPairingTrust: personalTrust,
    readPreparationMembership: async () => ({ participantId: "fixture-participant", roomStatus: "open" }) as never,
  }));
  const body = { requestId: "fixture-native-human-approved-request", registrationId: registration.registrationId,
    chatId: "fixture-chat", environment: { roomId: "fixture-room", runId: "fixture-run" }, invitationSeconds: 900, pairingSeconds: 28800 };
  const issue = (value = body) => request(app).post("/api/account/session/agent-connections/reasoning-invitations")
    .set("Cookie", `helix_session=${browserSession}`).send(value);
  return { app, repository, registrations, runtimeStore, link, listBindings, resolveSession,
    trust, personalTrust, personalContractOwner, body, issue };
}

it("issues an exact private invitation from a live contract and denies replay after revocation", async () => {
  const contractId = "f2ea0f53-18d1-4f40-a62c-2ef6f98fe431";
  const contractIdentity = { profileRef: owner, accountSessionId: browserSession,
    nativeSessionCreatedAt: new Date(Date.now() - 60_000).toISOString(),
    deviceRef: device, executableSha256: "a".repeat(64), packageSha256: "b".repeat(64),
    mcpClientRef: actor.clientId, continuationRef: actor.taskId,
    supervisorClientSessionRef: "supervisor_client:exact",
    supervisorAccountSessionId: browserSession };
  const store = new SetupContractStore();
  const proposed = store.propose({ identity: contractIdentity, intent: {
    schema: "helix.setup_contract_intent.v1", request_id: contractId,
    declared_task_summary: "Pair this exact Codex chat", requested_lease_seconds: 86_400,
    scopes: [{ branch: "task_pairing", helix_chat_ref: "fixture-chat" }],
  } });
  store.approveOwner({ requestId: contractId, owner: contractIdentity,
    expectedRevision: proposed.reviewRevision });
  const h = await harness(actor, store);
  const body = { requestId: `setup-contract-pairing:${contractId}`,
    setupContractRequestId: contractId,
    registrationId: (await h.registrations.listOwned(owner))[0].registrationId,
    chatId: "fixture-chat", environment: null,
    invitationSeconds: 900, pairingSeconds: 86_370,
    invitationDelivery: "private_mcp" };
  const issue = (value = body) => request(h.app)
    .post("/api/account/session/agent-connections/reasoning-invitations")
    .set("Cookie", `helix_session=${browserSession}`).send(value);
  const issued = await issue();
  expect(issued.status, JSON.stringify(issued.body)).toBe(200);
  expect(issued.body).toMatchObject({ privatePickup: true, invitation: null,
    pairing: { chatId: "fixture-chat", state: "pending" } });
  expect((await fixturePool.query("SELECT * FROM helix_pairing_ledger")).rows).toHaveLength(1);
  store.revokeOwner({ requestId: contractId, owner: contractIdentity });
  const denied = await issue();
  expect(denied.status).toBe(409);
  expect(denied.body.error).toBe("setup_contract_pairing_not_current");
  expect((await fixturePool.query("SELECT * FROM helix_pairing_ledger")).rows).toHaveLength(1);
});

it("issues a reviewed ordinary P1 invitation only for its current owner and transport", async () => {
  const personal = { issuer: opaque("issuer", "casimirbot:personal-local"),
    profileId: owner, installationId: opaque("installation", device),
    clientId: `personal_mcp:sha256:${"a".repeat(64)}`,
    taskId: "fixture-personal-task" };
  const contractId = "a4883fe8-47b0-4cbd-a994-1deebfcb2ed4";
  const contractIdentity = {
    connectionKind: "personal_stdio" as const,
    profileRef: owner,
    accountSessionId: opaque("personal_mcp_grant", "fixture-grant"),
    nativeSessionCreatedAt: new Date(Date.now() - 60_000).toISOString(),
    deviceRef: device, executableSha256: "a".repeat(64), packageSha256: "b".repeat(64),
    mcpClientRef: personal.clientId, continuationRef: personal.taskId,
    supervisorClientSessionRef: "supervisor_client:personal-exact",
    supervisorAccountSessionId: "mcp:personal-exact",
  };
  const store = new SetupContractStore();
  const proposed = store.propose({ identity: contractIdentity, intent: {
    schema: "helix.setup_contract_intent.v1", request_id: contractId,
    declared_task_summary: "Pair this ordinary Codex chat", requested_lease_seconds: 86_400,
    scopes: [{ branch: "task_pairing", helix_chat_ref: "fixture-personal-chat" }],
  } });
  store.approveOwner({ requestId: contractId, owner: contractIdentity,
    expectedRevision: proposed.reviewRevision });
  const h = await harness(personal, store, "user");
  const body = { requestId: `setup-contract-pairing:${contractId}`,
    setupContractRequestId: contractId,
    registrationId: (await h.registrations.listOwned(owner))[0].registrationId,
    chatId: "fixture-personal-chat", environment: null,
    invitationSeconds: 900, pairingSeconds: 86_370,
    invitationDelivery: "private_mcp" };
  const issue = () => request(h.app)
    .post("/api/account/session/agent-connections/reasoning-invitations")
    .set("Cookie", `helix_session=${browserSession}`).send(body);
  expect((await issue()).status).toBe(200);
  expect(h.personalContractOwner).toHaveBeenCalledWith({
    sessionId: browserSession, profileId: owner, deviceId: device,
  });
  expect(h.trust).not.toHaveBeenCalled();
  h.personalContractOwner.mockResolvedValueOnce(null as never);
  expect((await issue()).body.error).toBe("setup_contract_pairing_not_current");
  store.revokeOwner({ requestId: contractId, owner: contractIdentity });
  expect((await issue()).body.error).toBe("setup_contract_pairing_not_current");
});

it("pairs an exact personal-local task only while its independent owner proof is current", async () => {
  const personal = { issuer: opaque("issuer", "casimirbot:personal-local"),
    profileId: owner, installationId: opaque("installation", device),
    clientId: `personal_mcp:sha256:${"a".repeat(64)}`,
    taskId: "fixture-personal-task" };
  const h = await harness(personal);
  const personalBody = { requestId: "fixture-personal-request",
    registrationId: (await h.registrations.listOwned(owner))[0].registrationId,
    chatId: "fixture-personal-chat", environment: null,
    invitationSeconds: 900, pairingSeconds: 28800 };
  const issue = () => request(h.app)
    .post("/api/account/session/agent-connections/reasoning-invitations")
    .set("Cookie", `helix_session=${browserSession}`).send(personalBody);
  const issued = await issue();
  expect(issued.status, JSON.stringify(issued.body)).toBe(200);
  expect(h.personalTrust).toHaveBeenCalledWith({ destination: personal,
    sessionId: browserSession, profileId: owner, deviceId: device });
  expect(h.trust).not.toHaveBeenCalled();
  expect(h.listBindings).not.toHaveBeenCalled();
  const transitions = new PairingTransitionService(h.repository, {
    destination: async () => personal, humanOwner: async () => owner,
  });
  await transitions.accept("fixture-personal-provider", issued.body.invitation);
  const restored = await new DurableReasoningBindingAccess(h.runtimeStore,
    async destination => expect(destination).toEqual(personal),
    async () => h.repository).restore({ destination: personal,
    pairingId: issued.body.pairing.id,
    clientSessionRef: "fixture-personal-client-session" });
  const current = () => request(h.app)
    .get("/api/account/session/agent-connections/reasoning-bindings/current?helix_conversation_id=fixture-personal-chat")
    .set("Cookie", `helix_session=${browserSession}`);
  expect((await current()).status).toBe(200);
  h.personalTrust.mockResolvedValue(false);
  expect((await current()).body.error).toBe("pairing_device_trust_required");
  expect((await issue()).body.error).toBe("pairing_device_trust_required");
  expect(restored.reasoning_binding_id).toBeTruthy();
});

it("does not turn a personal-local chat grant into environment pairing", async () => {
  const personal = { issuer: opaque("issuer", "casimirbot:personal-local"),
    profileId: owner, installationId: opaque("installation", device),
    clientId: `personal_mcp:sha256:${"a".repeat(64)}`,
    taskId: "fixture-personal-task" };
  const h = await harness(personal);
  const denied = await h.issue();
  expect(denied.status).toBe(409);
  expect(denied.body.error).toBe("pairing_environment_unavailable");
  expect(h.personalTrust).not.toHaveBeenCalled();
  expect((await fixturePool.query("SELECT * FROM helix_pairing_ledger")).rows).toHaveLength(0);
});

it("issues the actual native run with its native issuer, replays once, and revalidates accepted browser access", async () => {
  const h = await harness();
  const first = await h.issue();
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect((await h.issue()).body).toEqual(first.body);
  expect((await fixturePool.query("SELECT * FROM helix_pairing_ledger")).rows).toHaveLength(1);
  const transitions = new PairingTransitionService(h.repository, { destination: async () => actor, humanOwner: async () => owner });
  await transitions.accept("fixture-authenticated-provider", first.body.invitation);
  const restored = await new DurableReasoningBindingAccess(h.runtimeStore, async authenticated => {
    expect(authenticated).toEqual(actor);
  }, async () => h.repository).restore({ destination: actor, pairingId: first.body.pairing.id,
    clientSessionRef: "fixture-runtime-client-session" });
  const current = () => request(h.app).get("/api/account/session/agent-connections/reasoning-bindings/current?helix_conversation_id=fixture-chat")
    .set("Cookie", `helix_session=${browserSession}`);
  expect((await current()).status).toBe(200);
  const mirror = (body: Record<string, unknown>) => request(h.app)
    .post(`/api/account/session/agent-connections/reasoning-bindings/${restored.reasoning_binding_id}/codex-mirror-target`)
    .set("Cookie", `helix_session=${browserSession}`).send(body);
  expect((await mirror({ helix_conversation_id: "fixture-chat",
    approve_visible_transcript_read: true })).body).toMatchObject({
      task_id: actor.taskId, binding_id: restored.reasoning_binding_id,
      read_scope: "user_visible_messages_only", room_visible: false });
  expect((await mirror({ helix_conversation_id: "fixture-chat" })).status).toBe(400);
  expect((await mirror({ helix_conversation_id: "another-chat",
    approve_visible_transcript_read: true })).status).toBe(409);
  h.link.status = "revoked";
  expect((await current()).body.error).toBe("pairing_account_link_required");
  expect((await mirror({ helix_conversation_id: "fixture-chat",
    approve_visible_transcript_read: true })).body.error).toBe("pairing_account_link_required");
  expect((await h.issue()).body.error).toBe("pairing_account_link_required");
});

it.each(["absent_link", "revoked_link", "expired_delegation", "foreign_delegation", "wrong_delegation", "untrusted"])("rejects native issuance with %s and writes no pairing", async fault => {
  const h = await harness();
  if (fault === "absent_link") h.listBindings.mockResolvedValue({ schema: "helix.agent_account_bindings.v1", oauth_ready: false, bindings: [] });
  if (fault === "revoked_link") h.link.status = "revoked";
  if (fault === "expired_delegation") h.resolveSession.mockImplementation(async id => id === browserSession ? { session_id: id, profile: { profile_id: owner } } : null);
  if (fault === "foreign_delegation") h.resolveSession.mockImplementation(async id => ({ session_id: id!, profile: { profile_id: id === delegatedSession ? "fixture-foreign" : owner } }));
  if (fault === "wrong_delegation") h.trust.mockResolvedValue({ trusted: true, delegated_account_session_id: browserSession });
  if (fault === "untrusted") h.trust.mockResolvedValue({ trusted: false, delegated_account_session_id: delegatedSession });
  const denied = await h.issue();
  expect(denied.status).toBe(403);
  expect((await fixturePool.query("SELECT * FROM helix_pairing_ledger")).rows).toHaveLength(0);
});

it.each(["wrong_native_client", "oauth_client_with_native_issuer", "foreign_oauth_issuer", "oauth_run"])("keeps issuer/client/run namespaces distinct: %s", async fault => {
  const destination = { ...actor };
  if (fault === "wrong_native_client") destination.clientId = opaque("mcp_client:native_desktop", "fixture-foreign");
  if (fault === "oauth_client_with_native_issuer") destination.clientId = "mcp_client:oauth:fixture";
  if (fault === "foreign_oauth_issuer") destination.issuer = opaque("issuer", "https://foreign.example/");
  const h = await harness(destination);
  if (fault === "oauth_run") {
    await fixturePool.query("UPDATE helix_agent_runs SET issuer=$1", [h.link.issuer]);
    await fixturePool.query("UPDATE helix_agent_run_room_bindings SET issuer=$1", [h.link.issuer]);
  }
  const denied = await h.issue();
  expect(denied.status).toBe(fault === "oauth_run" ? 409 : 403);
  expect((await fixturePool.query("SELECT * FROM helix_pairing_ledger")).rows).toHaveLength(0);
});
