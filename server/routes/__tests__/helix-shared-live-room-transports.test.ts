import express from "express";
import crypto from "node:crypto";
import request from "supertest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { buildHelixAccountCapabilityPolicy,
  buildHelixSharedRealtimeRoomsExperimentPolicy } from "@shared/helix-account-session";
import { HELIX_AGENT_RUN_WRITE_SCOPE } from "@shared/contracts/helix-agent-api.v1";
import { HELIX_ENVIRONMENT_ACTION_READ_SCOPE,
  HELIX_ENVIRONMENT_ACTION_WRITE_SCOPE } from
  "@shared/helix-environment-action";
import {
  HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE,
  HELIX_SHARED_LIVE_ROOM_READ_SCOPE,
  HELIX_SHARED_LIVE_ROOM_SOURCE_MANAGE_SCOPE,
} from "@shared/contracts/helix-shared-live-room-agent.v1";
import { createHelixMcpServer } from "../../mcp/helix-mcp-server";
import { createHelixMcpRouter } from "../helix-mcp";
import { createHelixSharedLiveRoomRouter } from "../helix-shared-live-rooms";
import type { HelixAgentApiPrincipal } from "../../services/helix-agent-api/types";
import {
  SharedLiveRoomBindingStoreError,
  type SharedLiveRoomBindingStore,
  type SharedLiveRoomRunChatBinding,
  type SharedLiveRoomRunRoomBinding,
} from "../../services/shared-live-room-control/binding-store";
import { SharedLiveRoomControlService } from "../../services/shared-live-room-control/service";
import { signNativeSourceReviewProof } from "../../services/shared-live-room-control/native-source-review-proof";
import { ownerNodeRef } from "../../services/shared-live-room-control/owner-node-proof";
import { validateSharedLiveRoomToolCatalog } from "../../../scripts/lib/helix-shared-live-room-live-acceptance";

const ROOM_ID = "shared_realtime_room:room-transport-12345678";
const RUN_ID = "run_room_transport_12345678";
const NOW = "2026-07-26T20:00:00.000Z";

const principal = (
  scopes: readonly string[] = [
    HELIX_SHARED_LIVE_ROOM_READ_SCOPE,
    HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE,
    HELIX_SHARED_LIVE_ROOM_SOURCE_MANAGE_SCOPE,
    HELIX_AGENT_RUN_WRITE_SCOPE,
  ],
  accountType: "developer" | "user" = "developer",
): HelixAgentApiPrincipal => {
  const accountPolicy = buildHelixAccountCapabilityPolicy(accountType);
  return {
    tenantId: "tenant-room-transport",
    issuer: "https://issuer.example",
    subjectId: "subject-room-transport",
    accountProfileId: "profile-room-transport",
    accountType,
    scopes: new Set(scopes),
    tokenExpiresAt: "2099-01-01T00:00:00.000Z",
    accountContext: {
      session_id: "external-oauth:room-transport",
      profile_id: "profile-room-transport",
      trusted_account_session: true,
      account_session: null,
      account_policy: accountPolicy,
    },
  };
};

const receiptFlags = {
  api_version: "v1",
  ok: true,
  reentry_required: true,
  answer_authority: false,
  assistant_answer: false,
  terminal_eligible: false,
  raw_content_included: false,
};

const roomProjection = {
  schema: "helix.shared_realtime_room.v1",
  room_id: ROOM_ID,
  title: "Transport room",
  status: "waiting_for_participant",
  answer_authority: false,
  assistant_answer: false,
  terminal_eligible: false,
  raw_content_included: false,
};

type ControlDouble = {
  joinRoom: ReturnType<typeof vi.fn>;
  listRooms: ReturnType<typeof vi.fn>;
  inspectRoom: ReturnType<typeof vi.fn>;
  createRoom: ReturnType<typeof vi.fn>;
  inspectNativeReviewedSourceReadiness: ReturnType<typeof vi.fn>;
  listSourceBindings: ReturnType<typeof vi.fn>;
  listSourceBindingsForContext: ReturnType<typeof vi.fn>;
  readSourceBindingForContext: ReturnType<typeof vi.fn>;
  createSourceBinding: ReturnType<typeof vi.fn>;
};

const controlDouble = (): ControlDouble => {
  const listReceipt = {
    ...receiptFlags,
    schema: "helix.shared_live_room.list_receipt.v1",
    operation: "room.list",
    content_role: "room_control_observation_not_assistant_answer",
    rooms: [roomProjection],
  };
  const createReceipt = {
    ...receiptFlags,
    schema: "helix.shared_live_room.create_receipt.v1",
    operation: "room.create",
    content_role: "room_control_receipt_not_assistant_answer",
    room: roomProjection,
  };
  const sourceReceipt = {
    ...receiptFlags,
    schema: "helix.shared_live_room.source_create_receipt.v1",
    operation: "room.source.create",
    content_role: "source_binding_receipt_not_assistant_answer",
    room_id: ROOM_ID,
    binding: {
      binding_id: "room_source_binding:transport",
      room_id: ROOM_ID,
      source_id: "room-source:transport",
      status: "pending_credential_claim",
      answer_authority: false,
      assistant_answer: false,
      terminal_eligible: false,
      raw_content_included: false,
    },
    credential_delivery: {
      schema: "helix.shared_live_room.credential_delivery.v1",
      claim_handle: "room_source_claim_transport_123456789",
      claim_url: "https://rooms.example/claim/transport",
      expires_at: "2026-07-26T20:05:00.000Z",
      delivery_status: "pending_claim",
      bearer_included: false,
      plugin_config_included: false,
      answer_authority: false,
      assistant_answer: false,
      terminal_eligible: false,
      raw_content_included: false,
    },
    execution_enabled: false,
    command_execution_enabled: false,
  };
  return {
    joinRoom: vi.fn().mockResolvedValue({ status: 201, idempotencyReplayed: false,
      body: { ...createReceipt, schema: "helix.shared_live_room.join_receipt.v1", operation: "room.join" } }),
    listRooms: vi.fn().mockResolvedValue(listReceipt),
    inspectRoom: vi.fn().mockResolvedValue({
      ...listReceipt,
      schema: "helix.shared_live_room.inspect_receipt.v1",
      operation: "room.inspect",
      room: roomProjection,
      rooms: undefined,
    }),
    createRoom: vi.fn().mockResolvedValue({
      status: 201,
      body: createReceipt,
      idempotencyReplayed: true,
    }),
    inspectNativeReviewedSourceReadiness: vi.fn().mockResolvedValue(undefined),
    listSourceBindings: vi.fn().mockResolvedValue({
      ...receiptFlags,
      schema: "helix.shared_live_room.source_list_receipt.v1",
      operation: "room.source.list",
      content_role: "source_binding_observation_not_assistant_answer",
      room_id: ROOM_ID,
      bindings: [],
    }),
    readSourceBindingForContext: vi.fn().mockResolvedValue(null),
    listSourceBindingsForContext: vi.fn().mockResolvedValue({
      ...receiptFlags, schema: "helix.shared_live_room.source_list_receipt.v1",
      operation: "room.source.list", room_id: ROOM_ID, bindings: [],
      content_role: "source_binding_observation_not_assistant_answer",
    }),
    createSourceBinding: vi.fn().mockResolvedValue({
      status: 201,
      body: sourceReceipt,
      idempotencyReplayed: false,
    }),
  };
};

const roomBinding: SharedLiveRoomRunRoomBinding = {
  bindingId: "agent_room_binding:transport",
  runId: RUN_ID,
  owner: {
    tenantId: "tenant-room-transport",
    issuer: "https://issuer.example",
    subjectId: "subject-room-transport",
    accountProfileId: "profile-room-transport",
  },
  roomId: ROOM_ID,
  authorizedByProfileId: "profile-room-transport",
  participantIdAtBind: "room_participant:sensitive",
  memberRoleAtBind: "owner",
  consentVersionAtBind: 1,
  consentReceiptRefAtBind: "room-consent:transport:1",
  status: "active",
  version: 1,
  createdAt: NOW,
  updatedAt: NOW,
  revokedAt: null,
  revokeReason: null,
};

const chatBinding: SharedLiveRoomRunChatBinding = {
  bindingId: "agent_chat_binding:transport",
  browserProfileId: "profile-room-transport",
  chatSessionId: "private-chat-session-id",
  claimExpiresAt: "2026-07-26T20:10:00.000Z",
  runId: RUN_ID,
  owner: roomBinding.owner,
  status: "active",
  contextSnapshot: null,
  contextSnapshotRef: "agent-chat-context:sha256:transport",
  contextMessageCount: 4,
  contextCharCount: 320,
  createdAt: NOW,
  updatedAt: NOW,
  claimedAt: NOW,
  revokedAt: null,
  revokeReason: null,
};

type BindingDouble = {
  bindRunToRoom: ReturnType<typeof vi.fn>;
  claimPendingChatBinding: ReturnType<typeof vi.fn>;
  revokeRunRoomBindingForOwner: ReturnType<typeof vi.fn>;
  revokeClaimedRunChatBindingForOwner: ReturnType<typeof vi.fn>;
};

const bindingDouble = (): BindingDouble => ({
  bindRunToRoom: vi.fn().mockResolvedValue(roomBinding),
  claimPendingChatBinding: vi.fn().mockResolvedValue(chatBinding),
  revokeRunRoomBindingForOwner: vi.fn().mockResolvedValue({
    binding: {
      ...roomBinding,
      status: "revoked",
      version: 2,
      revokedAt: NOW,
      revokeReason: "external_agent_owner_revoked_run_room_binding",
    },
    revocationStatus: "revoked",
  }),
  revokeClaimedRunChatBindingForOwner: vi.fn().mockResolvedValue({
    binding: {
      ...chatBinding,
      status: "revoked",
      revokedAt: NOW,
      revokeReason: "external_agent_owner_revoked_run_chat_binding",
    },
    revocationStatus: "revoked",
  }),
});

type ControlFacade = SharedLiveRoomControlService | ControlDouble;

const asControl = (value: ControlFacade): SharedLiveRoomControlService =>
  value as unknown as SharedLiveRoomControlService;

type BindingFacade = Pick<
  SharedLiveRoomBindingStore,
  | "bindRunToRoom"
  | "claimPendingChatBinding"
  | "revokeRunRoomBindingForOwner"
  | "revokeClaimedRunChatBindingForOwner"
>;

const asBindings = (value: BindingDouble): BindingFacade =>
  value as unknown as BindingFacade;

const restApp = (input?: {
  control?: ControlFacade;
  bindings?: BindingDouble;
  authPrincipal?: HelixAgentApiPrincipal;
  contextReader?: NonNullable<Parameters<typeof createHelixSharedLiveRoomRouter>[0]>["readHostedMinecraftContext"];
  credentialReader?: NonNullable<Parameters<typeof createHelixSharedLiveRoomRouter>[0]>["readSourceCredentialState"];
  worldAuthorityReader?: NonNullable<Parameters<typeof createHelixSharedLiveRoomRouter>[0]>["readCompanionWorldAuthority"];
  worldAuthorityWriter?: NonNullable<Parameters<typeof createHelixSharedLiveRoomRouter>[0]>["configureCompanionWorldAuthority"];
  worldEnvironmentList?: NonNullable<Parameters<typeof createHelixSharedLiveRoomRouter>[0]>["listCompanionWorldEnvironments"];
  sourceCandidates?: NonNullable<Parameters<typeof createHelixSharedLiveRoomRouter>[0]>["listSourceCandidates"];
  playerReleaseRequests?: NonNullable<Parameters<typeof createHelixSharedLiveRoomRouter>[0]>["listPlayerReleaseRequests"];
  playerReleaseReader?: NonNullable<Parameters<typeof createHelixSharedLiveRoomRouter>[0]>["readPlayerRelease"];
}): express.Express => {
  const app = express();
  app.use(
    "/api/v1/rooms",
    createHelixSharedLiveRoomRouter({
      controlService: asControl(input?.control ?? controlDouble()),
      bindingStore: asBindings(input?.bindings ?? bindingDouble()),
      authenticate: async () => input?.authPrincipal ?? principal(),
      readHostedMinecraftContext: input?.contextReader,
      readSourceCredentialState: input?.credentialReader,
      readCompanionWorldAuthority: input?.worldAuthorityReader,
      configureCompanionWorldAuthority: input?.worldAuthorityWriter,
      listCompanionWorldEnvironments: input?.worldEnvironmentList,
      listSourceCandidates: input?.sourceCandidates,
      listPlayerReleaseRequests: input?.playerReleaseRequests,
      readPlayerRelease: input?.playerReleaseReader,
      rateLimit: false,
      enforceTransportSecurity: false,
    }),
  );
  return app;
};

describe("Shared Live Room REST facade", () => {
  const invite = `helix_live_${"x".repeat(32)}`;
  it("accepts only a current native owner-node review for the exact Fabric world", async () => {
    const roomId = "shared_realtime_room:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const localRoomId = "shared_realtime_room:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const worldId = `minecraft:integrated-path-sha256:${"a".repeat(64)}`;
    const keys = crypto.generateKeyPairSync("ed25519");
    const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
    const issuer = "https://issuer.example";
    const clientId = "native-review-test";
    vi.stubEnv("HELIX_AGENT_OAUTH_ISSUER", issuer);
    vi.stubEnv("HELIX_AGENT_OAUTH_NATIVE_CLIENT_ID", clientId);
    vi.stubEnv("HELIX_NATIVE_REVIEWED_SOURCE_QUALIFICATION", "0");
    const nativePrincipal = { ...principal(undefined, "user"),
      oauthClientRef: `oauth_client:${crypto.createHash("sha256")
        .update(`${issuer}\n${clientId}`).digest("hex")}`,
      accountContext: { ...principal(undefined, "user").accountContext,
        account_policy: buildHelixSharedRealtimeRoomsExperimentPolicy("user") } };
    const now = Date.now();
    const proof = signNativeSourceReviewProof("https://casimirbot.com", {
      schema: "casimir.native_hosted_source_review_proof.v1",
      room_id: roomId, local_room_id: localRoomId,
      world_id: worldId, adapter: "minecraft.fabric_mod.v1",
      review_ref: "setup_contract:cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      issued_at_ms: now, review_expires_at_ms: now + 60 * 60_000,
      node_public_key: publicKey,
    }, keys.privateKey);
    const control = controlDouble();
    const bindingId = "room_source_binding:dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const claimNativeSourceCredential = vi.fn(async () => ({
      binding: { binding_id: bindingId,
        expires_at: new Date(now + 60 * 60_000).toISOString() },
      pluginConfig: { endpoint: "https://casimirbot.com/api/room-ingress/v1/bindings/test",
        bearer_token: "test-native-bearer", source_id: "source-test",
        room_id: roomId, world_id: worldId,
        domain_adapter: "minecraft.fabric_mod.v1", execution_enabled: false },
    }));
    const app = express();
    app.use("/api/v1/rooms", createHelixSharedLiveRoomRouter({
      controlService: asControl(control),
      authenticate: async () => nativePrincipal,
      ownerNodeAttachmentStore: {
        operate: vi.fn(),
        nodeRef: ownerNodeRef(publicKey),
        async inspectForOwner() {
          return { node_ref: this.nodeRef, status: "reserved",
            expires_at: new Date(now + 15 * 60_000).toISOString() };
        },
      } as unknown as NonNullable<Parameters<typeof createHelixSharedLiveRoomRouter>[0]>["ownerNodeAttachmentStore"],
      claimNativeSourceCredential: claimNativeSourceCredential as unknown as
        NonNullable<Parameters<typeof createHelixSharedLiveRoomRouter>[0]>["claimNativeSourceCredential"],
      rateLimit: false, enforceTransportSecurity: false,
    }));
    const url = `/api/v1/rooms/${encodeURIComponent(roomId)}/sources/native-reviewed`;
    const preflightUrl = `${url}-preflight`;
    const body = { review_proof: proof, request: { world_id: worldId,
      domain_adapter: "minecraft.fabric_mod.v1" } };
    await request(app).post(preflightUrl)
      .send({ review_proof: proof }).expect(404);
    await request(app).post(url).set("Idempotency-Key", "native-source-review-closed")
      .send(body).expect(404);
    vi.stubEnv("HELIX_NATIVE_REVIEWED_SOURCE_QUALIFICATION", "1");
    await request(app).post(url).set("Idempotency-Key", "native-source-review-no-owner")
      .send(body).expect(404);
    vi.stubEnv("HELIX_NATIVE_REVIEWED_SOURCE_QUALIFICATION_OWNER",
      nativePrincipal.accountProfileId);
    await request(app).post(url).set("Idempotency-Key", "native-source-review-no-room")
      .send(body).expect(404);
    vi.stubEnv("HELIX_NATIVE_REVIEWED_SOURCE_QUALIFICATION_ROOM", localRoomId);
    await request(app).post(url).set("Idempotency-Key", "native-source-review-wrong-room")
      .send(body).expect(404);
    vi.stubEnv("HELIX_NATIVE_REVIEWED_SOURCE_QUALIFICATION_ROOM", roomId);
    const preflight = await request(app).post(preflightUrl)
      .send({ review_proof: proof }).expect(200);
    expect(preflight.body).toMatchObject({
      schema: "casimir.native_hosted_source_preflight.v1",
      room_id: roomId, world_id: worldId,
      source_created: false, credential_included: false,
      execution_enabled: false,
      player_release_commands_available: false,
      player_release_profile_proofs_available: false,
    });
    vi.stubEnv("HELIX_MINECRAFT_PLAYER_RELEASE_COMMANDS", "1");
    vi.stubEnv("HELIX_MINECRAFT_PROFILE_RELEASE_PROOFS", "1");
    vi.stubEnv("HELIX_MINECRAFT_PLAYER_RELEASE_ROOM_ID", roomId);
    const releaseReady = await request(app).post(preflightUrl)
      .send({ review_proof: proof }).expect(200);
    expect(releaseReady.body).toMatchObject({
      player_release_commands_available: true,
      player_release_profile_proofs_available: true,
      source_created: false, credential_included: false,
    });
    expect(control.inspectNativeReviewedSourceReadiness)
      .toHaveBeenCalledWith(expect.objectContaining({
        roomId, review: expect.objectContaining({ roomId, worldId }),
      }));
    expect(control.createSourceBinding).not.toHaveBeenCalled();
    const created = await request(app).post(url).set("Idempotency-Key", "native-source-review-001")
      .send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(control.createSourceBinding).toHaveBeenCalledWith(expect.objectContaining({
      roomId, nativeReviewedSource: expect.objectContaining({
        worldId, roomId, expiresAtMs: proof.review_expires_at_ms }),
    }));
    const claimed = await request(app).post(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/sources/${encodeURIComponent(bindingId)}/native-credential-claim`)
      .send({ review_proof: proof, claim_handle: "room_source_claim_test1234567890" })
      .expect(200);
    expect(claimed.headers["cache-control"]).toBe("no-store");
    expect(claimed.body).toMatchObject({ room_id: roomId,
      binding_id: bindingId, plugin_config: { world_id: worldId,
        execution_enabled: false } });
    expect(Date.parse(claimed.body.expires_at)).toBeGreaterThan(now);
    expect(claimNativeSourceCredential).toHaveBeenCalledWith(expect.objectContaining({
      bindingId, review: expect.objectContaining({ worldId }),
    }));
    await request(app).post(url).set("Idempotency-Key", "native-source-review-002")
      .send({ ...body, request: { ...body.request,
        world_id: `minecraft:integrated-path-sha256:${"b".repeat(64)}` } })
      .expect(403);
    const staleReview = await request(app).post(url).set("Idempotency-Key", "native-source-review-003")
      .send({ ...body, review_proof: { ...proof,
        node_public_key: crypto.generateKeyPairSync("ed25519").publicKey
          .export({ format: "der", type: "spki" }).toString("base64url") } })
      .expect(403);
    expect(staleReview.body).toMatchObject({ error: "source_binding_invalid" });
    vi.unstubAllEnvs();
  });
  it("keeps hosted Discord speaker links unavailable until explicitly enabled", async () => {
    const prior = process.env.DISCORD_ROOM_SPEAKER_LINKS_ENABLED;
    delete process.env.DISCORD_ROOM_SPEAKER_LINKS_ENABLED;
    try {
      const app = restApp();
      await request(app).get(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/discord-speaker-links/availability`)
        .expect(404);
      await request(app).get(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/discord-speaker-links/reviews`)
        .expect(404);
      await request(app).post(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/discord-speaker-links/challenges`)
        .send({ invitation_id: "discord_voice:22222222-2222-4222-8222-222222222222" })
        .expect(404);
    } finally {
      if (prior === undefined) delete process.env.DISCORD_ROOM_SPEAKER_LINKS_ENABLED;
      else process.env.DISCORD_ROOM_SPEAKER_LINKS_ENABLED = prior;
    }
  });
  it("keeps the owner isolated-speech current check unavailable until enabled", async () => {
    const prior = process.env.DISCORD_ISOLATED_STT_OWNER_CHECK_ENABLED;
    delete process.env.DISCORD_ISOLATED_STT_OWNER_CHECK_ENABLED;
    try {
      await request(restApp()).post(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/discord-voice/isolated-stt/current`)
        .send({}).expect(404);
      await request(restApp()).post(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/discord-voice/isolated-stt/claim-dispatch`)
        .send({}).expect(404);
      await request(restApp()).post(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/discord-voice/isolated-stt/claim-publication`)
        .send({}).expect(404);
      await request(restApp()).post(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/discord-voice/isolated-stt/activate-own-key`)
        .send({}).expect(404);
    } finally {
      if (prior === undefined) delete process.env.DISCORD_ISOLATED_STT_OWNER_CHECK_ENABLED;
      else process.env.DISCORD_ISOLATED_STT_OWNER_CHECK_ENABLED = prior;
    }
  });
  it("accepts a purpose-bound invitation and derives joining identity from OAuth", async () => {
    const control = controlDouble();
    const response = await request(restApp({ control })).post("/api/v1/rooms/join")
      .set("Idempotency-Key", "join-rest-001").send({ room_id: ROOM_ID, invite_code: invite }).expect(201);
    expect(control.joinRoom).toHaveBeenCalledWith({ actor: expect.objectContaining({ profileId: "profile-room-transport", authKind: "external_oauth" }),
      idempotencyKey: "join-rest-001", request: { room_id: ROOM_ID, invite_code: invite } });
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(JSON.stringify(response.body)).not.toContain(invite);
  });

  it.each(["profile_id", "consent", "provider_api_key"])("rejects extra %s at the invitation boundary", async (field) => {
    const control = controlDouble();
    const response = await request(restApp({ control })).post("/api/v1/rooms/join")
      .set("Idempotency-Key", "join-rest-001").send({ room_id: ROOM_ID, invite_code: invite, [field]: "forged" }).expect(400);
    expect(control.joinRoom).not.toHaveBeenCalled();
    expect(JSON.stringify(response.body)).not.toContain(invite);
  });

  it("requires both read and manage scopes before invitation redemption", async () => {
    for (const scopes of [[HELIX_SHARED_LIVE_ROOM_READ_SCOPE], [HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE]]) {
      const control = controlDouble();
      await request(restApp({ control, authPrincipal: principal(scopes) })).post("/api/v1/rooms/join")
        .set("Idempotency-Key", "join-rest-001").send({ room_id: ROOM_ID, invite_code: invite }).expect(403);
      expect(control.joinRoom).not.toHaveBeenCalled();
    }
  });

  it("does not permit invitations in query parameters or other operations", async () => {
    const control = controlDouble();
    await request(restApp({ control })).post("/api/v1/rooms/join").query({ invite_code: invite })
      .set("Idempotency-Key", "join-rest-001").send({ room_id: ROOM_ID, invite_code: invite }).expect(400);
    await request(restApp({ control })).post("/api/v1/rooms")
      .set("Idempotency-Key", "join-rest-001").send({ title: "Room", invite_code: invite }).expect(400);
    expect(control.joinRoom).not.toHaveBeenCalled();
    expect(control.createRoom).not.toHaveBeenCalled();
  });

  it("derives identity from OAuth principal and preserves durable create idempotency", async () => {
    const control = controlDouble();
    const response = await request(restApp({ control }))
      .post("/api/v1/rooms")
      .set("Idempotency-Key", "stable-room-create")
      .send({ title: "Transport room" })
      .expect(201);

    expect(response.headers.location).toBe(
      `/api/v1/rooms/${encodeURIComponent(ROOM_ID)}`,
    );
    expect(response.headers["idempotency-replayed"]).toBe("true");
    expect(control.createRoom).toHaveBeenCalledWith({
      actor: expect.objectContaining({
        authKind: "external_oauth",
        profileId: "profile-room-transport",
        idempotencyOwner: {
          tenantId: "tenant-room-transport",
          issuer: "https://issuer.example",
          subjectId: "subject-room-transport",
          accountProfileId: "profile-room-transport",
        },
      }),
      idempotencyKey: "stable-room-create",
      request: { title: "Transport room" },
    });
  });

  it("rejects caller-supplied identity before invoking the control service", async () => {
    const control = controlDouble();
    const response = await request(restApp({ control }))
      .post("/api/v1/rooms")
      .set("Idempotency-Key", "stable-room-create")
      .send({
        title: "Transport room",
        owner_profile_id: "forged-profile",
      })
      .expect(400);

    expect(response.body).toMatchObject({
      schema: "helix.shared_live_room.error.v1",
      api_version: "v1",
      error: "invalid_request",
    });
    expect(control.createRoom).not.toHaveBeenCalled();
  });

  it("never echoes credential-shaped request IDs, values, or schema keys", async () => {
    const control = controlDouble();
    const app = restApp({ control });
    const requestIdSecret = "agent_chat_claim_room_request_secret_123456";
    const listed = await request(app)
      .get("/api/v1/rooms")
      .set("X-Request-Id", requestIdSecret)
      .expect(200);
    expect(listed.headers["x-request-id"]).toMatch(/^room_req_/);
    expect(
      JSON.stringify({
        headers: listed.headers,
        body: listed.body,
      }),
    ).not.toContain(requestIdSecret);

    const sourceBearer = "helix_room_src_room_title_secret_123456";
    const rejectedTitle = await request(app)
      .post("/api/v1/rooms")
      .set("Idempotency-Key", "protected-room-title")
      .send({ title: sourceBearer })
      .expect(400);
    expect(rejectedTitle.body.error).toBe(
      "protected_sensitive_content_rejected",
    );
    expect(JSON.stringify(rejectedTitle.body)).not.toContain(sourceBearer);

    const unknownKeySecret = "room_source_claim_room_schema_key_secret_123456";
    const rejectedKey = await request(app)
      .post("/api/v1/rooms")
      .set("Idempotency-Key", "protected-room-key")
      .send({
        title: "Safe room",
        [unknownKeySecret]: true,
      })
      .expect(400);
    expect(rejectedKey.body.error).toBe("protected_sensitive_content_rejected");
    expect(JSON.stringify(rejectedKey.body)).not.toContain(unknownKeySecret);
    expect(control.createRoom).not.toHaveBeenCalled();
  });

  it("returns only a deferred credential handle for source creation", async () => {
    const control = controlDouble();
    const response = await request(restApp({ control }))
      .post(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/sources`)
      .set("Idempotency-Key", "stable-source-create")
      .send({ world_id: "minecraft:overworld" })
      .expect(201);

    expect(response.body).toMatchObject({
      credential_delivery: {
        claim_handle: "room_source_claim_transport_123456789",
        bearer_included: false,
        plugin_config_included: false,
      },
      execution_enabled: false,
      command_execution_enabled: false,
    });
    expect(JSON.stringify(response.body).toLowerCase()).not.toContain(
      "authorization: bearer",
    );
    expect(control.createSourceBinding).toHaveBeenCalledWith({
      actor: expect.objectContaining({
        profileId: "profile-room-transport",
      }),
      roomId: ROOM_ID,
      idempotencyKey: "stable-source-create",
      request: { world_id: "minecraft:overworld" },
    });
  });

  it("returns credential-free status only after exact source owner checks", async () => {
    const control = controlDouble();
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    control.readSourceBindingForContext.mockResolvedValue({
      binding_id: bindingId, room_id: ROOM_ID, status: "active",
      source_id: "source:one", world_id: "minecraft:world-one",
      domain_adapter: "minecraft.fabric_mod.v1",
      scopes: ["world_events:write", "heartbeat:write"],
      expires_at: "2026-07-27T20:00:00.000Z", revoked_at: null,
      last_used_at: NOW,
    } as never);
    const credentialReader = vi.fn(async () => ({ bindingId, active: true as const,
      expiresAtMs: Date.parse("2026-07-27T20:00:00.000Z") }));
    const path = `/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/sources/${encodeURIComponent(bindingId)}/credential-status`;
    const result = await request(restApp({ control, credentialReader }))
      .get(path).expect(200);
    expect(result.body).toMatchObject({
      schema: "casimir.hosted_room_source_credential_status.v1",
      room_id: ROOM_ID, binding_id: bindingId, active: true,
      source: { source_id: "source:one", world_id: "minecraft:world-one",
        domain_adapter: "minecraft.fabric_mod.v1" },
      credential_included: false, raw_content_included: false,
    });
    expect(JSON.stringify(result.body)).not.toContain("token");
    expect(credentialReader).toHaveBeenCalledWith({ roomId: ROOM_ID,
      bindingId, ownerProfileId: "profile-room-transport" });
    expect(control.readSourceBindingForContext).toHaveBeenCalledTimes(2);
    control.readSourceBindingForContext.mockResolvedValue(null);
    await request(restApp({ control, credentialReader })).get(path).expect(404);
    expect(credentialReader).toHaveBeenCalledTimes(1);
    control.readSourceBindingForContext
      .mockResolvedValueOnce({ binding_id: bindingId,
        room_id: ROOM_ID, status: "active", source_id: "source:one",
        world_id: "minecraft:world-one" } as never)
      .mockResolvedValueOnce(null);
    await request(restApp({ control, credentialReader })).get(path).expect(404);
    expect(credentialReader).toHaveBeenCalledTimes(2);
  });

  it("requires separate action-read scope for exact companion authority", async () => {
    const control = controlDouble();
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    const environmentBindingId = "environment:exact";
    control.readSourceBindingForContext.mockResolvedValue({
      binding_id: bindingId, room_id: ROOM_ID, status: "active",
      source_id: "source:one", world_id: "minecraft:world-one",
    } as never);
    const worldAuthorityReader = vi.fn(async () => ({ authority: {
      command_authority_id: "authority:one", room_id: ROOM_ID,
      room_source_binding_id: bindingId,
      environment_binding_id: environmentBindingId,
      source_id: "source:one", world_id: "minecraft:world-one",
    }, memberGrant: { command_authority_id: "authority:one",
      room_id: ROOM_ID, environment_binding_id: environmentBindingId },
      memberGrants: [] })) as unknown as NonNullable<
        Parameters<typeof createHelixSharedLiveRoomRouter>[0]
      >["readCompanionWorldAuthority"];
    const path = `/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/sources/${encodeURIComponent(bindingId)}/companion-world-authority/${encodeURIComponent(environmentBindingId)}`;
    await request(restApp({ control, worldAuthorityReader }))
      .get(path).expect(403);
    const allowed = await request(restApp({ control, worldAuthorityReader,
      authPrincipal: principal([
        HELIX_SHARED_LIVE_ROOM_SOURCE_MANAGE_SCOPE,
        HELIX_ENVIRONMENT_ACTION_READ_SCOPE,
      ]) })).get(path).expect(200);
    expect(allowed.body).toMatchObject({
      schema: "casimir.hosted_companion_world_authority.v1",
      room_id: ROOM_ID, binding_id: bindingId,
      environment_binding_id: environmentBindingId,
      available: true, credential_included: false,
    });
    expect(worldAuthorityReader).toHaveBeenCalledTimes(1);
    expect(control.readSourceBindingForContext).toHaveBeenCalledTimes(2);
    control.readSourceBindingForContext.mockReset()
      .mockResolvedValueOnce({ binding_id: bindingId,
        room_id: ROOM_ID, status: "active", source_id: "source:one",
        world_id: "minecraft:world-one" } as never)
      .mockResolvedValueOnce(null);
    await request(restApp({ control, worldAuthorityReader,
      authPrincipal: principal([
        HELIX_SHARED_LIVE_ROOM_SOURCE_MANAGE_SCOPE,
        HELIX_ENVIRONMENT_ACTION_READ_SCOPE,
      ]) })).get(path).expect(404);
  });

  it("sets only a finite owner-scoped world-build prerequisite for the exact Fabric source", async () => {
    const control = controlDouble();
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    const environmentBindingId = "environment:exact";
    const source = { binding_id: bindingId, room_id: ROOM_ID,
      status: "active", domain_adapter: "minecraft.fabric_mod.v1",
      source_id: "source:one", world_id: "minecraft:world-one" };
    control.readSourceBindingForContext.mockResolvedValue(source as never);
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const worldEnvironmentList = vi.fn(async () => [{
      environment_binding_id: environmentBindingId,
      room_source_binding_id: bindingId, room_id: ROOM_ID,
      source_id: source.source_id, world_id: source.world_id,
      owner_controls_visible: true,
    }]) as unknown as NonNullable<Parameters<
      typeof createHelixSharedLiveRoomRouter>[0]>["listCompanionWorldEnvironments"];
    const worldAuthorityReader = vi.fn(async () => ({ authority: null,
      memberGrant: null, memberGrants: [] })) as unknown as NonNullable<
        Parameters<typeof createHelixSharedLiveRoomRouter>[0]
      >["readCompanionWorldAuthority"];
    const worldAuthorityWriter = vi.fn(async () => ({ authority: {
      command_authority_id: "authority:one", expires_at: expiresAt,
      room_source_binding_id: bindingId,
      source_id: source.source_id, world_id: source.world_id,
      environment_binding_id: environmentBindingId,
    }, ownerGrant: { command_grant_id: "grant:one",
      command_authority_id: "authority:one", expires_at: expiresAt },
    })) as unknown as NonNullable<Parameters<
      typeof createHelixSharedLiveRoomRouter>[0]>["configureCompanionWorldAuthority"];
    const path = `/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/sources/${encodeURIComponent(bindingId)}/companion-world-authority/${encodeURIComponent(environmentBindingId)}`;
    const dependencies = { control, worldEnvironmentList,
      worldAuthorityReader, worldAuthorityWriter };
    await request(restApp(dependencies)).post(path)
      .send({ expires_at: expiresAt }).expect(403);
    expect(worldAuthorityWriter).not.toHaveBeenCalled();
    const admitted = await request(restApp({ ...dependencies,
      authPrincipal: principal([HELIX_SHARED_LIVE_ROOM_SOURCE_MANAGE_SCOPE,
        HELIX_ENVIRONMENT_ACTION_WRITE_SCOPE]) }))
      .post(path).send({ expires_at: expiresAt }).expect(200);
    expect(admitted.body).toMatchObject({ available: true,
      authority: { command_authority_id: "authority:one" },
      member_grant: { command_grant_id: "grant:one" },
      credential_included: false });
    expect(worldAuthorityWriter).toHaveBeenCalledWith({ roomId: ROOM_ID,
      ownerProfileId: "profile-room-transport",
      environmentBindingId, authorityProfile: "world_operator",
      autonomyMode: "approved_categories",
      approvedCategories: ["world_build"], expiresAt });
    control.readSourceBindingForContext.mockResolvedValue({ ...source,
      world_id: "minecraft:other" } as never);
    await request(restApp({ ...dependencies,
      authPrincipal: principal([HELIX_SHARED_LIVE_ROOM_SOURCE_MANAGE_SCOPE,
        HELIX_ENVIRONMENT_ACTION_WRITE_SCOPE]) }))
      .post(path).send({ expires_at: expiresAt }).expect(404);
    expect(worldAuthorityWriter).toHaveBeenCalledTimes(1);
  });

  it("discovers only the active hosted environment for the owned Fabric source", async () => {
    const control = controlDouble();
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    const source = { binding_id: bindingId, room_id: ROOM_ID,
      status: "active", domain_adapter: "minecraft.fabric_mod.v1",
      source_id: "source:one", world_id: "minecraft:world-one" };
    control.readSourceBindingForContext.mockResolvedValue(source as never);
    const hosted = {
      environment_binding_id: "environment_binding:hosted-exact",
      room_source_binding_id: bindingId, room_id: ROOM_ID,
      source_id: source.source_id, world_id: source.world_id,
      owner_controls_visible: true, connection_status: "active",
    };
    const worldEnvironmentList = vi.fn(async () => [hosted,
    { environment_binding_id: "environment_binding:local-other",
      room_source_binding_id: "room_source_binding:local",
      room_id: ROOM_ID, source_id: source.source_id,
      world_id: source.world_id, owner_controls_visible: true,
      connection_status: "active",
    }]) as unknown as NonNullable<Parameters<
      typeof createHelixSharedLiveRoomRouter>[0]>["listCompanionWorldEnvironments"];
    const path = `/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/sources/${encodeURIComponent(bindingId)}/companion-environment-binding`;
    const dependencies = { control, worldEnvironmentList };
    await request(restApp(dependencies)).get(path).expect(403);
    const scoped = { ...dependencies, authPrincipal: principal([
      HELIX_SHARED_LIVE_ROOM_SOURCE_MANAGE_SCOPE,
      HELIX_ENVIRONMENT_ACTION_WRITE_SCOPE]) };
    const found = await request(restApp(scoped)).get(path).expect(200);
    expect(found.body).toMatchObject({
      schema: "casimir.hosted_companion_environment_binding.v1",
      binding_id: bindingId, source_id: source.source_id,
      world_id: source.world_id,
      environment_binding_id: "environment_binding:hosted-exact",
      credential_included: false, raw_content_included: false,
    });
    expect(found.headers["cache-control"]).toBe("no-store");
    worldEnvironmentList.mockResolvedValueOnce([hosted,
      { ...hosted, environment_binding_id:
        "environment_binding:hosted-duplicate" }] as never);
    await request(restApp(scoped)).get(path).expect(409);
    control.readSourceBindingForContext.mockResolvedValue({ ...source,
      world_id: "minecraft:other" } as never);
    await request(restApp(scoped)).get(path).expect(409);
  });

  it("reads an exact hosted Minecraft context only through source-owner admission", async () => {
    const control = controlDouble();
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    control.readSourceBindingForContext.mockResolvedValue({ binding_id: bindingId,
      world_id: "minecraft:fixture-world", status: "active" } as never);
    const context = { ref: "snapshot:current", summary: "Measured Minecraft state: player at 4, 70, 9",
      observed_at_ms: Date.parse(NOW), evidence_refs: ["snapshot:current"] };
    const contextReader = vi.fn(async () => context);
    const path = `/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/sources/${encodeURIComponent(bindingId)}/context`;
    const result = await request(restApp({ control, contextReader })).get(path).expect(200);
    expect(result.body).toMatchObject({
      schema: "casimir.hosted_room_minecraft_context.v1",
      room_id: ROOM_ID, binding_id: bindingId,
      world_id: "minecraft:fixture-world", available: true, context,
      answer_authority: false, raw_content_included: false,
    });
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(control.readSourceBindingForContext).toHaveBeenCalledTimes(1);
    expect(control.readSourceBindingForContext).toHaveBeenCalledWith({
      actor: expect.objectContaining({ profileId: "profile-room-transport" }),
      roomId: ROOM_ID, bindingId,
    });
    expect(contextReader).toHaveBeenCalledWith(expect.objectContaining({
      roomId: ROOM_ID, bindingId, expectedWorldId: "minecraft:fixture-world",
      ownerProfileId: "profile-room-transport",
    }));
    const live = await request(restApp({ control, contextReader }))
      .get(`${path}?audience=gpt_live`).expect(200);
    expect(live.body.requested_audience).toBe("gpt_live");
    expect(contextReader).toHaveBeenLastCalledWith(expect.objectContaining({
      roomId: ROOM_ID, bindingId, audience: "gpt_live",
    }));
    const codex = await request(restApp({ control, contextReader }))
      .get(`${path}?audience=paired_codex`).expect(200);
    expect(codex.body.requested_audience).toBe("paired_codex");
    expect(contextReader).toHaveBeenLastCalledWith(expect.objectContaining({
      roomId: ROOM_ID, bindingId, audience: "paired_codex",
    }));
    await request(restApp({ control, contextReader }))
      .get(`${path}?audience=all`).expect(400);
    await request(restApp({ control, contextReader,
      authPrincipal: principal([HELIX_SHARED_LIVE_ROOM_READ_SCOPE,
        HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE]) })).get(path).expect(403);
    expect(contextReader).toHaveBeenCalledTimes(3);
  });

  it("routes context discovery separately from ingress management and retains source scope", async () => {
    const control = controlDouble();
    const path = `/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/sources/context-inventory`;
    const result = await request(restApp({ control })).get(path).expect(200);
    expect(result.body).toMatchObject({ room_id: ROOM_ID, bindings: [], raw_content_included: false });
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(control.listSourceBindingsForContext).toHaveBeenCalledWith({
      actor: expect.objectContaining({ profileId: "profile-room-transport" }), roomId: ROOM_ID,
    });
    expect(control.listSourceBindings).not.toHaveBeenCalled();
    await request(restApp({ control, authPrincipal: principal([
      HELIX_SHARED_LIVE_ROOM_READ_SCOPE, HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE,
    ]) })).get(path).expect(403);
    expect(control.listSourceBindingsForContext).toHaveBeenCalledTimes(1);
  });

  it("lets only the source-scoped owner read pending Fabric sharing assertions", async () => {
    const control = controlDouble();
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    const sourceId = "room-source:fabric";
    const worldId = "minecraft:fixture-world";
    control.readSourceBindingForContext.mockResolvedValue({ room_id: ROOM_ID,
      binding_id: bindingId, source_id: sourceId,
        world_id: worldId, domain_adapter: "minecraft.fabric_mod.v1",
        status: "active" } as never);
    const sourceCandidates = vi.fn(async () => [{ bindingId, roomId: ROOM_ID,
      ownerProfileId: "profile-room-transport", sourceId, worldId,
      domainAdapter: "minecraft.fabric_mod.v1" }] as never);
    const playerReleaseRequests = vi.fn(async () => [{
      releaseId: "minecraft_player_release:22222222-2222-4222-8222-222222222222",
      actorRef: "observed_actor:0123456789abcdef01234567",
      audience: "gpt_live" as const,
      requestedAt: "2026-11-01T12:00:00Z",
      reviewUntil: "2026-11-01T12:15:00Z",
      expiresAt: "2026-11-02T12:00:00Z",
    }]);
    const path = `/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/sources/${encodeURIComponent(bindingId)}/player-release-requests`;
    vi.stubEnv("HELIX_MINECRAFT_PLAYER_RELEASE_COMMANDS", "0");
    try {
      await request(restApp({ control, sourceCandidates,
        playerReleaseRequests })).get(path).expect(404);
      expect(control.readSourceBindingForContext).not.toHaveBeenCalled();
      vi.stubEnv("HELIX_MINECRAFT_PLAYER_RELEASE_COMMANDS", "1");
      await request(restApp({ control, sourceCandidates,
        playerReleaseRequests })).get(path).expect(404);
      vi.stubEnv("HELIX_MINECRAFT_PLAYER_RELEASE_ROOM_ID", ROOM_ID);
      const result = await request(restApp({ control, sourceCandidates,
        playerReleaseRequests })).get(path).expect(200);
      expect(result.body).toMatchObject({
        schema: "helix.minecraft_player_release_review.v1",
        operation: "room.source.player_release_requests",
        room_id: ROOM_ID, binding_id: bindingId,
        requests: [{ actor_ref: "observed_actor:0123456789abcdef01234567",
          audience: "gpt_live" }], activation_available: false,
        answer_authority: false, raw_content_included: false,
      });
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(JSON.stringify(result.body)).not.toContain("player_uuid");
      expect(playerReleaseRequests).toHaveBeenCalledWith(expect.objectContaining({
        throwOnStoreError: true }));
      expect(control.listSourceBindings).not.toHaveBeenCalled();
      expect(control.readSourceBindingForContext).toHaveBeenCalledWith({
        actor: expect.objectContaining({ profileId: "profile-room-transport" }),
        roomId: ROOM_ID, bindingId,
      });
      await request(restApp({ control, sourceCandidates,
        playerReleaseRequests, authPrincipal: principal([
          HELIX_SHARED_LIVE_ROOM_READ_SCOPE,
          HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE,
        ]) })).get(path).expect(403);
      expect(playerReleaseRequests).toHaveBeenCalledTimes(1);
      await request(restApp({ control, sourceCandidates,
        playerReleaseRequests })).get(path.replace(
          encodeURIComponent(bindingId),
          encodeURIComponent("room_source_binding:other"))).expect(404);
      expect(playerReleaseRequests).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns only a current exact-audience release receipt to the source owner", async () => {
    const control = controlDouble();
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    const sourceId = "room-source:fabric";
    const worldId = "minecraft:fixture-world";
    const actorRef = "observed_actor:0123456789abcdef01234567";
    control.readSourceBindingForContext.mockResolvedValue({ room_id: ROOM_ID,
      binding_id: bindingId, source_id: sourceId,
        world_id: worldId, domain_adapter: "minecraft.fabric_mod.v1",
        status: "active" } as never);
    const sourceCandidates = vi.fn(async () => [{ bindingId, roomId: ROOM_ID,
      ownerProfileId: "profile-room-transport", sourceId, worldId,
      domainAdapter: "minecraft.fabric_mod.v1" }] as never);
    const expiresAtMs = Date.now() + 60_000;
    const playerReleaseReader = vi.fn(async () => ({
      releaseId: "minecraft_player_release:22222222-2222-4222-8222-222222222222", expiresAtMs,
    }));
    const path = `/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/sources/${encodeURIComponent(bindingId)}/player-release-current?actor_ref=${actorRef}&audience=paired_codex`;
    vi.stubEnv("HELIX_MINECRAFT_PLAYER_RELEASE_COMMANDS", "1");
    vi.stubEnv("HELIX_MINECRAFT_PLAYER_RELEASE_ROOM_ID", ROOM_ID);
    try {
      const result = await request(restApp({ control, sourceCandidates,
        playerReleaseReader })).get(path).expect(200);
      expect(result.body).toMatchObject({
        schema: "helix.minecraft_player_release_current.v1",
        room_id: ROOM_ID, binding_id: bindingId, actor_ref: actorRef,
        audience: "paired_codex", available: true,
        release: { release_id: "minecraft_player_release:22222222-2222-4222-8222-222222222222",
          expires_at: new Date(expiresAtMs).toISOString() },
        answer_authority: false, raw_content_included: false,
      });
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(playerReleaseReader).toHaveBeenCalledWith(expect.objectContaining({
        actorRef, audience: "paired_codex",
      }));
      expect(control.listSourceBindings).not.toHaveBeenCalled();
      await request(restApp({ control, sourceCandidates,
        playerReleaseReader, authPrincipal: principal([
          HELIX_SHARED_LIVE_ROOM_READ_SCOPE,
          HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE,
        ]) })).get(path).expect(403);
      await request(restApp({ control, sourceCandidates,
        playerReleaseReader })).get(path.replace(actorRef,
          "observed_actor:wrong")).expect(400);
      expect(playerReleaseReader).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it("binds the exact owner run and claims chat without exposing chat identity", async () => {
    const bindings = bindingDouble();
    const app = restApp({ bindings });

    const run = await request(app)
      .post("/api/v1/rooms/run-bindings")
      .send({ run_id: RUN_ID, room_id: ROOM_ID })
      .expect(201);
    expect(run.body).toMatchObject({
      operation: "room.run.bind",
      binding_ref: "agent_room_binding:transport",
      run_id: RUN_ID,
      room_id: ROOM_ID,
      answer_authority: false,
    });
    expect(run.body).not.toHaveProperty("participant_id_at_bind");
    expect(bindings.bindRunToRoom).toHaveBeenCalledWith({
      owner: roomBinding.owner,
      runId: RUN_ID,
      roomId: ROOM_ID,
    });

    const chat = await request(app)
      .post("/api/v1/rooms/chat-bindings/claim")
      .send({
        run_id: RUN_ID,
        claim_handle: "agent_chat_claim_transport_123456789",
      })
      .expect(201);
    expect(chat.body).toMatchObject({
      operation: "room.chat_binding.claim",
      binding_ref: "agent_chat_binding:transport",
      run_id: RUN_ID,
      context_message_count: 4,
      answer_authority: false,
    });
    expect(chat.body).not.toHaveProperty("chat_session_id");
    expect(chat.body).not.toHaveProperty("browser_profile_id");
  });

  it("withdraws exact opaque run/chat bindings even after room policy is locked", async () => {
    const bindings = bindingDouble();
    const app = restApp({
      bindings,
      authPrincipal: principal(undefined, "user"),
    });

    const run = await request(app)
      .delete(
        `/api/v1/rooms/run-bindings/${encodeURIComponent(
          roomBinding.bindingId,
        )}`,
      )
      .expect(200);
    expect(run.body).toMatchObject({
      schema: "helix.shared_live_room.run_unbind_receipt.v1",
      operation: "room.run.unbind",
      binding_ref: roomBinding.bindingId,
      binding_status: "revoked",
      revocation_status: "revoked",
      answer_authority: false,
    });
    expect(run.body).not.toHaveProperty("run_id");
    expect(run.body).not.toHaveProperty("room_id");
    expect(bindings.revokeRunRoomBindingForOwner).toHaveBeenCalledWith({
      owner: roomBinding.owner,
      bindingRef: roomBinding.bindingId,
    });

    const chat = await request(app)
      .delete(
        `/api/v1/rooms/chat-bindings/${encodeURIComponent(
          chatBinding.bindingId,
        )}`,
      )
      .expect(200);
    expect(chat.body).toMatchObject({
      schema: "helix.shared_live_room.chat_binding_unbind_receipt.v1",
      operation: "room.chat_binding.unbind",
      binding_ref: chatBinding.bindingId,
      binding_status: "revoked",
      revocation_status: "revoked",
      answer_authority: false,
    });
    expect(chat.body).not.toHaveProperty("run_id");
    expect(chat.body).not.toHaveProperty("chat_session_id");
    expect(bindings.revokeClaimedRunChatBindingForOwner).toHaveBeenCalledWith({
      owner: roomBinding.owner,
      bindingRef: chatBinding.bindingId,
    });
  });

  it("blocks room reads and every new attachment mutation after policy is locked", async () => {
    const bindings = bindingDouble();
    const app = restApp({
      control: new SharedLiveRoomControlService(),
      bindings,
      authPrincipal: principal(undefined, "user"),
    });

    const responses = [
      await request(app).get("/api/v1/rooms").expect(403),
      await request(app)
        .get(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}`)
        .expect(403),
      await request(app)
        .post("/api/v1/rooms")
        .set("Idempotency-Key", "locked-room-create")
        .send({ title: "Blocked" })
        .expect(403),
      await request(app)
        .get(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/sources`)
        .expect(403),
      await request(app)
        .post(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/sources`)
        .set("Idempotency-Key", "locked-source-create")
        .send({ world_id: "minecraft:overworld" })
        .expect(403),
      await request(app)
        .post("/api/v1/rooms/run-bindings")
        .send({ run_id: RUN_ID, room_id: ROOM_ID })
        .expect(403),
      await request(app)
        .post("/api/v1/rooms/chat-bindings/claim")
        .send({
          run_id: RUN_ID,
          claim_handle: "agent_chat_claim_transport_123456789",
        })
        .expect(403),
    ];

    for (const response of responses) {
      expect(response.body).toMatchObject({
        schema: "helix.shared_live_room.error.v1",
        error: "account_policy_blocked",
        retryable: false,
      });
    }
    expect(bindings.bindRunToRoom).not.toHaveBeenCalled();
    expect(bindings.claimPendingChatBinding).not.toHaveBeenCalled();
  });

  it("rejects body or query identity on binding withdrawal", async () => {
    const bindings = bindingDouble();
    const app = restApp({ bindings });
    await request(app)
      .delete(
        `/api/v1/rooms/run-bindings/${encodeURIComponent(
          roomBinding.bindingId,
        )}?run_id=${encodeURIComponent(RUN_ID)}`,
      )
      .expect(400);
    await request(app)
      .delete(
        `/api/v1/rooms/chat-bindings/${encodeURIComponent(
          chatBinding.bindingId,
        )}`,
      )
      .send({ chat_session_id: "private-chat-session-id" })
      .expect(400);
    expect(bindings.revokeRunRoomBindingForOwner).not.toHaveBeenCalled();
    expect(bindings.revokeClaimedRunChatBindingForOwner).not.toHaveBeenCalled();
  });

  it("keeps command execution disabled with a stable typed failure", async () => {
    const response = await request(restApp())
      .post(`/api/v1/rooms/${encodeURIComponent(ROOM_ID)}/commands`)
      .send({ command: "time set day" })
      .expect(501);

    expect(response.body).toEqual(
      expect.objectContaining({
        schema: "helix.shared_live_room.error.v1",
        api_version: "v1",
        error: "command_execution_not_enabled",
        retryable: false,
        details: {
          execution_enabled: false,
          sensor_credentials_accepted: false,
        },
      }),
    );
  });

  it("does not admit room tools without their dedicated OAuth scope", async () => {
    const response = await request(
      restApp({
        authPrincipal: principal([HELIX_SHARED_LIVE_ROOM_READ_SCOPE]),
      }),
    )
      .post("/api/v1/rooms")
      .set("Idempotency-Key", "stable-room-create")
      .send({ title: "Blocked" })
      .expect(403);
    expect(response.body.error).toBe("insufficient_scope");
    expect(response.headers["www-authenticate"]).toContain(
      `scope="${HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE}"`,
    );
  });

  it("requires both room-manage and run-write scopes for run and chat attachment", async () => {
    const app = restApp({
      authPrincipal: principal([HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE]),
    });
    for (const requestPath of [
      "/api/v1/rooms/run-bindings",
      "/api/v1/rooms/chat-bindings/claim",
    ]) {
      const response = await request(app)
        .post(requestPath)
        .send(
          requestPath.endsWith("run-bindings")
            ? { run_id: RUN_ID, room_id: ROOM_ID }
            : {
                run_id: RUN_ID,
                claim_handle: "agent_chat_claim_transport_123456789",
              },
        )
        .expect(403);
      expect(response.body).toMatchObject({
        error: "insufficient_scope",
        details: {
          required_scope: HELIX_AGENT_RUN_WRITE_SCOPE,
          required_oauth_scopes: [HELIX_AGENT_RUN_WRITE_SCOPE],
        },
      });
      expect(response.headers["www-authenticate"]).toContain(
        `scope="${HELIX_AGENT_RUN_WRITE_SCOPE}"`,
      );
    }
  });

  it("requires both room-manage and run-write scopes for run and chat withdrawal", async () => {
    const scopeCases = [
      {
        granted: [HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE],
        missing: HELIX_AGENT_RUN_WRITE_SCOPE,
      },
      {
        granted: [HELIX_AGENT_RUN_WRITE_SCOPE],
        missing: HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE,
      },
    ] as const;

    for (const scopeCase of scopeCases) {
      const bindings = bindingDouble();
      const app = restApp({
        bindings,
        authPrincipal: principal(scopeCase.granted),
      });
      const responses = [
        await request(app)
          .delete(
            `/api/v1/rooms/run-bindings/${encodeURIComponent(
              roomBinding.bindingId,
            )}`,
          )
          .expect(403),
        await request(app)
          .delete(
            `/api/v1/rooms/chat-bindings/${encodeURIComponent(
              chatBinding.bindingId,
            )}`,
          )
          .expect(403),
      ];

      for (const response of responses) {
        expect(response.body).toMatchObject({
          error: "insufficient_scope",
          details: {
            required_scope: scopeCase.missing,
            required_oauth_scopes: [scopeCase.missing],
          },
        });
        expect(response.headers["www-authenticate"]).toContain(
          `scope="${scopeCase.missing}"`,
        );
      }
      expect(bindings.revokeRunRoomBindingForOwner).not.toHaveBeenCalled();
      expect(
        bindings.revokeClaimedRunChatBindingForOwner,
      ).not.toHaveBeenCalled();
    }
  });
});

describe("Shared Live Room MCP facade", () => {
  const connect = async (input?: {
    scopes?: readonly string[];
    control?: ControlFacade;
    bindings?: BindingDouble;
    authPrincipal?: HelixAgentApiPrincipal;
  }) => {
    const server = createHelixMcpServer({
      principal: input?.authPrincipal ?? principal(input?.scopes),
      roomControlService: asControl(input?.control ?? controlDouble()),
      roomBindingStore: asBindings(input?.bindings ?? bindingDouble()),
    });
    const client = new Client(
      { name: "room-facade-test", version: "1.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      client,
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  };

  it("joins an invitation through the shared service as the authenticated account", async () => {
    const control = controlDouble(); const connection = await connect({ control });
    const invite = `helix_live_${"a".repeat(32)}`;
    try {
      const tools = await connection.client.listTools();
      expect(tools.tools.find(tool => tool.name === "helix_room_join")).toMatchObject({
        annotations: { readOnlyHint: false, idempotentHint: true },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: [HELIX_SHARED_LIVE_ROOM_READ_SCOPE, HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE] }] },
      });
      const result = await connection.client.callTool({ name: "helix_room_join", arguments: {
        idempotency_key: "mcp-join-001", request: { room_id: ROOM_ID, invite_code: invite },
      } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ operation: "room.join", idempotency_replayed: false,
        receipt: { room: { room_id: ROOM_ID }, answer_authority: false, assistant_answer: false } });
      expect(control.joinRoom).toHaveBeenCalledWith(expect.objectContaining({ actor: expect.objectContaining({ profileId: "profile-room-transport" }),
        idempotencyKey: "mcp-join-001", request: { room_id: ROOM_ID, invite_code: invite } }));
      expect(JSON.stringify(result)).not.toContain(invite);
    } finally { await connection.close(); }
  });

  it.each([[HELIX_SHARED_LIVE_ROOM_READ_SCOPE], [HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE]])("requires both join scopes %#", async scope => {
    const control = controlDouble(); const connection = await connect({ control, scopes: scope });
    try {
      const result = await connection.client.callTool({ name: "helix_room_join", arguments: {
        idempotency_key: "mcp-join-001", request: { room_id: ROOM_ID, invite_code: `helix_live_${"a".repeat(32)}` },
      } });
      expect(result.isError).toBe(true); expect(control.joinRoom).not.toHaveBeenCalled();
    } finally { await connection.close(); }
  });

  it("rejects forged participant identity and consent before joining", async () => {
    const control = controlDouble(); const connection = await connect({ control });
    try {
      for (const extra of [{ profile_id: "owner" }, { consent: { microphone_to_model: true } }]) {
        const result = await connection.client.callTool({ name: "helix_room_join", arguments: { idempotency_key: "mcp-join-001",
          request: { room_id: ROOM_ID, invite_code: `helix_live_${"a".repeat(32)}`, ...extra } } });
        expect(result.isError).toBe(true);
      }
      expect(control.joinRoom).not.toHaveBeenCalled();
    } finally { await connection.close(); }
  });

  it("lists a stable OAuth-upgrade catalog and exposes no chat enumeration", async () => {
    // This suite owns the room/run families. Other independently tested MCP
    // families may coexist, but must not change when the caller upgrades scope.
    const roomRunNames = (tools: { name: string }[]) => tools.map(tool => tool.name)
      .filter(name => /^(helix_room_|helix_run_)/u.test(name)).sort();
    const expectedRoomRunNames = [
      "helix_room_bind_run",
      "helix_room_claim_chat_binding",
      "helix_room_command_request",
      "helix_room_consent_grant",
      "helix_room_consent_revoke",
      "helix_room_create",
      "helix_room_floor_acquire",
      "helix_room_floor_inspect",
      "helix_room_floor_release",
      "helix_room_inspect",
      "helix_room_join",
      "helix_room_list",
      "helix_room_presence_set",
      "helix_room_source_create",
      "helix_room_source_list",
      "helix_room_unbind_chat",
      "helix_room_unbind_run",
      "helix_run_cancel",
      "helix_run_context_import",
      "helix_run_context_read",
      "helix_run_continue",
      "helix_run_evidence_reenter",
      "helix_run_fetch_evidence",
      "helix_run_inspect",
      "helix_run_list_events",
      "helix_run_start",
    ];
    let fullCatalogNames: string[] = [];
    const connection = await connect();
    try {
      expect(connection.client.getInstructions()).toContain(
        "source creation returns only an opaque secure-delivery handle",
      );
      expect(connection.client.getInstructions()).toContain(
        "command execution is disabled",
      );
      const listed = await connection.client.listTools();
      expect(validateSharedLiveRoomToolCatalog(listed.tools)).toEqual([]);
      const names = listed.tools.map((tool) => tool.name).sort();
      fullCatalogNames = names;
      expect(new Set(names).size).toBe(names.length);
      expect(roomRunNames(listed.tools)).toEqual(expectedRoomRunNames);
      expect(names.some((name) => name.includes("chat_list"))).toBe(false);
      expect(
        listed.tools.find(
          (tool) => tool.name === "helix_room_claim_chat_binding",
        ),
      ).toMatchObject({
        annotations: {
          idempotentHint: false,
        },
        _meta: {
          securitySchemes: [
            {
              type: "oauth2",
              scopes: [
                HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE,
                HELIX_AGENT_RUN_WRITE_SCOPE,
              ],
            },
          ],
        },
      });
    } finally {
      await connection.close();
    }

    const readOnly = await connect({
      scopes: [HELIX_SHARED_LIVE_ROOM_READ_SCOPE],
    });
    try {
      const listed = await readOnly.client.listTools();
      expect(roomRunNames(listed.tools)).toEqual(expectedRoomRunNames);
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(fullCatalogNames);
    } finally {
      await readOnly.close();
    }
  });

  it("returns safe source delivery and typed disabled-command MCP results", async () => {
    const connection = await connect();
    try {
      const created = await connection.client.callTool({
        name: "helix_room_source_create",
        arguments: {
          room_id: ROOM_ID,
          idempotency_key: "mcp-source-create",
          request: { world_id: "minecraft:overworld" },
        },
      });
      expect(created.isError).not.toBe(true);
      expect(created.structuredContent).toMatchObject({
        operation: "room.source.create",
        receipt: {
          credential_delivery: {
            claim_handle: "room_source_claim_transport_123456789",
            bearer_included: false,
            plugin_config_included: false,
          },
          execution_enabled: false,
          command_execution_enabled: false,
        },
      });
      expect(
        JSON.stringify(created.structuredContent).toLowerCase(),
      ).not.toContain("authorization: bearer");

      const command = await connection.client.callTool({
        name: "helix_room_command_request",
        arguments: {
          room_id: ROOM_ID,
          command: "time set day",
        },
      });
      expect(command.isError).toBe(true);
      expect(command.structuredContent).toMatchObject({
        schema: "helix.shared_live_room.error.v1",
        error: "command_execution_not_enabled",
        details: {
          execution_enabled: false,
          sensor_credentials_accepted: false,
        },
      });
    } finally {
      await connection.close();
    }
  });

  it("claims only an opaque browser handle and does not return chat IDs", async () => {
    const connection = await connect();
    try {
      const result = await connection.client.callTool({
        name: "helix_room_claim_chat_binding",
        arguments: {
          request: {
            run_id: RUN_ID,
            claim_handle: "agent_chat_claim_transport_123456789",
          },
        },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        operation: "room.chat_binding.claim",
        binding_ref: "agent_chat_binding:transport",
        run_id: RUN_ID,
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain(
        "private-chat-session-id",
      );
    } finally {
      await connection.close();
    }
  });

  it("withdraws opaque bindings through MCP after room policy loss", async () => {
    const bindings = bindingDouble();
    const connection = await connect({
      bindings,
      authPrincipal: principal(undefined, "user"),
    });
    try {
      const run = await connection.client.callTool({
        name: "helix_room_unbind_run",
        arguments: { binding_ref: roomBinding.bindingId },
      });
      expect(run.isError).not.toBe(true);
      expect(run.structuredContent).toMatchObject({
        operation: "room.run.unbind",
        binding_ref: roomBinding.bindingId,
        binding_status: "revoked",
      });

      const chat = await connection.client.callTool({
        name: "helix_room_unbind_chat",
        arguments: { binding_ref: chatBinding.bindingId },
      });
      expect(chat.isError).not.toBe(true);
      expect(chat.structuredContent).toMatchObject({
        operation: "room.chat_binding.unbind",
        binding_ref: chatBinding.bindingId,
        binding_status: "revoked",
      });
      expect(JSON.stringify(chat.structuredContent)).not.toContain(
        "private-chat-session-id",
      );
    } finally {
      await connection.close();
    }
  });

  it("blocks MCP room reads and every new attachment mutation after policy is locked", async () => {
    const bindings = bindingDouble();
    const connection = await connect({
      control: new SharedLiveRoomControlService(),
      bindings,
      authPrincipal: principal(undefined, "user"),
    });
    try {
      const results = [
        await connection.client.callTool({
          name: "helix_room_list",
          arguments: {},
        }),
        await connection.client.callTool({
          name: "helix_room_inspect",
          arguments: { room_id: ROOM_ID },
        }),
        await connection.client.callTool({
          name: "helix_room_create",
          arguments: {
            idempotency_key: "locked-room-create",
            request: { title: "Blocked" },
          },
        }),
        await connection.client.callTool({
          name: "helix_room_source_list",
          arguments: { room_id: ROOM_ID },
        }),
        await connection.client.callTool({
          name: "helix_room_source_create",
          arguments: {
            room_id: ROOM_ID,
            idempotency_key: "locked-source-create",
            request: { world_id: "minecraft:overworld" },
          },
        }),
        await connection.client.callTool({
          name: "helix_room_bind_run",
          arguments: {
            request: { run_id: RUN_ID, room_id: ROOM_ID },
          },
        }),
        await connection.client.callTool({
          name: "helix_room_claim_chat_binding",
          arguments: {
            request: {
              run_id: RUN_ID,
              claim_handle: "agent_chat_claim_transport_123456789",
            },
          },
        }),
      ];

      for (const result of results) {
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          schema: "helix.shared_live_room.error.v1",
          error: "account_policy_blocked",
          retryable: false,
        });
      }
      expect(bindings.bindRunToRoom).not.toHaveBeenCalled();
      expect(bindings.claimPendingChatBinding).not.toHaveBeenCalled();
    } finally {
      await connection.close();
    }
  });

  it("requires both room-manage and run-write scopes for MCP withdrawal", async () => {
    const scopeCases = [
      {
        granted: [HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE],
        missing: HELIX_AGENT_RUN_WRITE_SCOPE,
      },
      {
        granted: [HELIX_AGENT_RUN_WRITE_SCOPE],
        missing: HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE,
      },
    ] as const;

    for (const scopeCase of scopeCases) {
      const bindings = bindingDouble();
      const connection = await connect({
        scopes: scopeCase.granted,
        bindings,
      });
      try {
        const results = [
          await connection.client.callTool({
            name: "helix_room_unbind_run",
            arguments: { binding_ref: roomBinding.bindingId },
          }),
          await connection.client.callTool({
            name: "helix_room_unbind_chat",
            arguments: { binding_ref: chatBinding.bindingId },
          }),
        ];

        for (const result of results) {
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: "insufficient_scope",
            details: {
              required_scope: scopeCase.missing,
              required_oauth_scopes: [scopeCase.missing],
            },
          });
          const meta = (
            result as unknown as {
              _meta?: Record<string, unknown>;
            }
          )._meta;
          const challenges = meta?.["mcp/www_authenticate"];
          expect(challenges).toEqual([expect.any(String)]);
          const challenge = (challenges as string[])[0];
          expect(challenge).toContain(HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE);
          expect(challenge).toContain(HELIX_AGENT_RUN_WRITE_SCOPE);
        }
        expect(bindings.revokeRunRoomBindingForOwner).not.toHaveBeenCalled();
        expect(
          bindings.revokeClaimedRunChatBindingForOwner,
        ).not.toHaveBeenCalled();
      } finally {
        await connection.close();
      }
    }
  });

  it("rejects extra MCP withdrawal identity before calling the binding store", async () => {
    const bindings = bindingDouble();
    const connection = await connect({ bindings });
    try {
      const run = await connection.client.callTool({
        name: "helix_room_unbind_run",
        arguments: {
          binding_ref: roomBinding.bindingId,
          run_id: RUN_ID,
        },
      });
      const chat = await connection.client.callTool({
        name: "helix_room_unbind_chat",
        arguments: {
          binding_ref: chatBinding.bindingId,
          chat_session_id: "private-chat-session-id",
        },
      });

      for (const result of [run, chat]) {
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain(
          "Input validation error",
        );
      }
      expect(bindings.revokeRunRoomBindingForOwner).not.toHaveBeenCalled();
      expect(
        bindings.revokeClaimedRunChatBindingForOwner,
      ).not.toHaveBeenCalled();
    } finally {
      await connection.close();
    }
  });

  it("passes only the principal owner tuple and fails foreign opaque refs closed", async () => {
    const bindings = bindingDouble();
    bindings.revokeRunRoomBindingForOwner.mockRejectedValue(
      new SharedLiveRoomBindingStoreError(
        "run_room_binding_not_found",
        404,
        "Run-room binding not found.",
      ),
    );
    bindings.revokeClaimedRunChatBindingForOwner.mockRejectedValue(
      new SharedLiveRoomBindingStoreError(
        "chat_binding_not_found",
        404,
        "Chat binding not found.",
      ),
    );
    const foreignPrincipal = {
      ...principal(),
      subjectId: "subject-room-foreign",
    };
    const connection = await connect({
      bindings,
      authPrincipal: foreignPrincipal,
    });
    try {
      const run = await connection.client.callTool({
        name: "helix_room_unbind_run",
        arguments: { binding_ref: roomBinding.bindingId },
      });
      expect(run.isError).toBe(true);
      expect(run.structuredContent).toMatchObject({
        error: "run_room_binding_not_found",
        retryable: false,
      });
      expect(JSON.stringify(run.structuredContent)).not.toContain(RUN_ID);
      expect(JSON.stringify(run.structuredContent)).not.toContain(ROOM_ID);
      expect(bindings.revokeRunRoomBindingForOwner).toHaveBeenCalledWith({
        owner: {
          ...roomBinding.owner,
          subjectId: "subject-room-foreign",
        },
        bindingRef: roomBinding.bindingId,
      });

      const chat = await connection.client.callTool({
        name: "helix_room_unbind_chat",
        arguments: { binding_ref: chatBinding.bindingId },
      });
      expect(chat.isError).toBe(true);
      expect(chat.structuredContent).toMatchObject({
        error: "chat_binding_not_found",
        retryable: false,
      });
      expect(JSON.stringify(chat.structuredContent)).not.toContain(
        "private-chat-session-id",
      );
      expect(bindings.revokeClaimedRunChatBindingForOwner).toHaveBeenCalledWith(
        {
          owner: {
            ...roomBinding.owner,
            subjectId: "subject-room-foreign",
          },
          bindingRef: chatBinding.bindingId,
        },
      );
    } finally {
      await connection.close();
    }
  });

  it("forwards the same room service through stateless MCP HTTP transport", async () => {
    const control = controlDouble();
    const app = express();
    app.use(
      "/mcp",
      createHelixMcpRouter({
        createServer: ({ principal, service }) =>
          createHelixMcpServer({
            principal,
            service,
            roomControlService: asControl(control),
            roomBindingStore: asBindings(bindingDouble()),
          }),
        authenticate: async () => principal(),
        rateLimit: false,
        enforceTransportSecurity: false,
      }),
    );

    const response = await request(app)
      .post("/mcp")
      .set("Content-Type", "application/json")
      .set("Accept", "application/json, text/event-stream")
      .set("MCP-Protocol-Version", "2025-06-18")
      .send({
        jsonrpc: "2.0",
        id: "room-list-http",
        method: "tools/call",
        params: {
          name: "helix_room_list",
          arguments: {},
        },
      })
      .expect(200);

    expect(response.body).toMatchObject({
      jsonrpc: "2.0",
      id: "room-list-http",
      result: {
        structuredContent: {
          operation: "room.list",
          answer_authority: false,
        },
      },
    });
    expect(control.listRooms).toHaveBeenCalledTimes(1);

    const claimed = await request(app)
      .post("/mcp")
      .set("Content-Type", "application/json")
      .set("Accept", "application/json, text/event-stream")
      .set("MCP-Protocol-Version", "2025-06-18")
      .send({
        jsonrpc: "2.0",
        id: "chat-claim-http",
        method: "tools/call",
        params: {
          name: "helix_room_claim_chat_binding",
          arguments: {
            request: {
              run_id: RUN_ID,
              claim_handle: "agent_chat_claim_transport_123456789",
            },
          },
        },
      })
      .expect(200);
    expect(claimed.body).toMatchObject({
      jsonrpc: "2.0",
      id: "chat-claim-http",
      result: {
        structuredContent: {
          operation: "room.chat_binding.claim",
          binding_ref: "agent_chat_binding:transport",
        },
      },
    });
  });
});
