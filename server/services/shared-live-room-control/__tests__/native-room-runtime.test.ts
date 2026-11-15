import { beforeEach, describe, expect, it, vi } from "vitest";
const accountStore = vi.hoisted(() => ({ getAccountSessionById: vi.fn(), getAccountCapabilityPolicy: vi.fn() }));
vi.mock("../../helix-account/account-session-store", () => accountStore);
import { assertNativeSharedRoomAccount,
  configureNativeCompanionWorldAuthority,
  readNativeCompanionSourceCredentialState,
  readNativeCompanionWorldAuthority,
  runNativeSharedRoomOperation } from "../native-room-runtime";
import type { NativeSharedLiveRoomConnection } from "../native-room-connection";

const account = { profileId: "profile-a", sessionId: "session-a" };
beforeEach(() => {
  accountStore.getAccountSessionById.mockReset().mockResolvedValue({ profile: { profile_id: "profile-a" } });
  accountStore.getAccountCapabilityPolicy.mockReset().mockResolvedValue({ feature_flags: ["shared_realtime_rooms"], locked_features: [] });
});

describe("native room operation admission", () => {
  const harness = () => {
    const receipt = { ok: true, rooms: [] };
    const connection = { generationFor: vi.fn(() => 1), list: vi.fn(async () => receipt),
      inspect: vi.fn(async () => receipt), listHostedSources: vi.fn(async () => receipt),
      readHostedSourceCredentialStatus: vi.fn(async () => ({
        bindingId: "binding:exact", active: true, expiresAtMs: 1234,
        source: { sourceId: "source:one", worldId: "world:one",
          domainAdapter: "minecraft.fabric_mod.v1" as const,
          scopes: ["world_events:write", "heartbeat:write"],
          expiresAt: "2026-07-27T20:00:00.000Z",
          lastUsedAt: "2026-07-26T20:00:00.000Z" } })),
      readHostedCompanionWorldAuthority: vi.fn(async () => ({
        authority: null, memberGrant: null, memberGrants: [] })),
      configureHostedCompanionWorldAuthority: vi.fn(async () => ({
        authority: { command_authority_id: "authority:one" },
        memberGrant: { command_grant_id: "grant:one" } })),
      readHostedMinecraftContext: vi.fn(async () => receipt),
      readHostedMinecraftPlayerReleaseCurrent: vi.fn(async () => ({
        available: true, release: { release_id: "minecraft_player_release:22222222-2222-4222-8222-222222222222",
          expires_at: "2026-09-25T13:30:00Z" } })),
      join: vi.fn(async () => receipt),
      issueDiscordVoiceBridgeTicket: vi.fn(async () => receipt),
      listDiscordTaskTranscriptOffers: vi.fn(async () => [{ offer_id: "discord_task_share:exact" }]),
      revokeDiscordTaskTranscriptOffer: vi.fn(async () => true),
      checkIsolatedSpeechReservation: vi.fn(async () => true),
      claimIsolatedSpeechDispatch: vi.fn(async () => true),
      checkIsolatedSpeechPublication: vi.fn(async () => ({ current: true,
        speaker: null })),
      claimIsolatedSpeechPublication: vi.fn(async () => ({ claimed: true,
        speaker: null })),
      activateOwnKeyIsolatedSpeech: vi.fn(async () => true),
      disconnectFor: vi.fn() };
    const assertAccount = vi.fn(async (_account: typeof account) => undefined);
    const getter = vi.fn(() => connection as unknown as NativeSharedLiveRoomConnection);
    return { connection, receipt, assertAccount, getter, dependencies: { assertAccount, connection: getter } };
  };
  it("checks current account admission before contacting the remote service", async () => {
    const h = harness(); h.assertAccount.mockRejectedValueOnce(new Error("account_unavailable"));
    await expect(runNativeSharedRoomOperation({ account, operation: "list" }, h.dependencies)).rejects.toThrow();
    expect(h.getter).not.toHaveBeenCalled(); expect(h.connection.list).not.toHaveBeenCalled();
  });
  it("rechecks account and connection after a hosted companion lease mutation", async () => {
    const h = harness();
    const input = { account,
      roomId: "shared_realtime_room:test", bindingId: "binding:one",
      environmentBindingId: "environment:one",
      expiresAt: "2026-11-07T20:00:00Z", idempotencyKey: "stable:key" };
    await expect(configureNativeCompanionWorldAuthority(input, h.dependencies))
      .resolves.toMatchObject({ authority: {
        command_authority_id: "authority:one" } });
    expect(h.connection.configureHostedCompanionWorldAuthority)
      .toHaveBeenCalledWith(account, input.roomId, input.bindingId,
        input.environmentBindingId, input.expiresAt, input.idempotencyKey);
    expect(h.assertAccount).toHaveBeenCalledTimes(2);
    h.connection.generationFor.mockReturnValueOnce(1)
      .mockReturnValueOnce(2);
    await expect(configureNativeCompanionWorldAuthority(input, h.dependencies))
      .rejects.toMatchObject({ code: "room_connection_changed",
        outcomeUnknown: true });
  });
  it.each(["list", "inspect", "join"] as const)("dispatches %s and rechecks admission before receipt delivery", async operation => {
    const h = harness(); const request = { room_id: "shared_realtime_room:test", invite_code: "fixture" };
    await expect(runNativeSharedRoomOperation({ account, operation, roomId: request.room_id, request, idempotencyKey: "key-0001" }, h.dependencies)).resolves.toEqual(h.receipt);
    expect(h.assertAccount).toHaveBeenCalledTimes(2);
    expect(h.connection[operation]).toHaveBeenCalledTimes(1);
  });
  it("rechecks the account before delivering an exact hosted source inventory", async () => {
    const h = harness(); const roomId = "shared_realtime_room:test";
    await expect(runNativeSharedRoomOperation({ account, operation: "source_list", roomId },
      h.dependencies)).resolves.toEqual(h.receipt);
    expect(h.connection.listHostedSources).toHaveBeenCalledWith(account, roomId);
    expect(h.assertAccount).toHaveBeenCalledTimes(2);
  });
  it("rechecks account and connection before delivering a current player release", async () => {
    const h = harness(); const roomId = "shared_realtime_room:test";
    const request = { binding_id: "binding:exact",
      actor_ref: "observed_actor:0123456789abcdef01234567",
      audience: "paired_codex" as const };
    const input = { account, operation: "source_player_release_current" as const,
      roomId, request };
    await expect(runNativeSharedRoomOperation(input, h.dependencies))
      .resolves.toMatchObject({ available: true });
    expect(h.connection.readHostedMinecraftPlayerReleaseCurrent)
      .toHaveBeenCalledWith(account, roomId, request.binding_id,
        request.actor_ref, request.audience);
    expect(h.assertAccount).toHaveBeenCalledTimes(2);
    h.connection.generationFor.mockReturnValueOnce(1).mockReturnValueOnce(2);
    await expect(runNativeSharedRoomOperation(input, h.dependencies))
      .rejects.toMatchObject({ code: "room_connection_changed" });
  });
  it("rechecks account and connection before internal credential-state delivery", async () => {
    const h = harness();
    const input = { account, roomId: "shared_realtime_room:test",
      bindingId: "binding:exact" };
    await expect(readNativeCompanionSourceCredentialState(input,
      h.dependencies)).resolves.toMatchObject({ bindingId: input.bindingId,
        active: true, expiresAtMs: 1234 });
    expect(h.connection.readHostedSourceCredentialStatus)
      .toHaveBeenCalledWith(account, input.roomId, input.bindingId);
    expect(h.assertAccount).toHaveBeenCalledTimes(2);
    h.connection.generationFor.mockReturnValueOnce(1)
      .mockReturnValueOnce(2);
    await expect(readNativeCompanionSourceCredentialState(input,
      h.dependencies)).rejects.toMatchObject({ code: "room_connection_changed" });
  });
  it("rechecks account and connection before internal world-authority delivery", async () => {
    const h = harness();
    const input = { account, roomId: "shared_realtime_room:test",
      bindingId: "binding:exact", environmentBindingId: "environment:exact" };
    await expect(readNativeCompanionWorldAuthority(input, h.dependencies))
      .resolves.toEqual({ authority: null, memberGrant: null,
        memberGrants: [] });
    expect(h.connection.readHostedCompanionWorldAuthority)
      .toHaveBeenCalledWith(account, input.roomId, input.bindingId,
        input.environmentBindingId);
    expect(h.assertAccount).toHaveBeenCalledTimes(2);
    h.connection.generationFor.mockReturnValueOnce(1)
      .mockReturnValueOnce(2);
    await expect(readNativeCompanionWorldAuthority(input, h.dependencies))
      .rejects.toMatchObject({ code: "room_connection_changed" });
  });
  it("recovers and revokes opaque task offers with a fresh owner account check", async () => {
    const h = harness(); const roomId = "shared_realtime_room:test";
    expect(await runNativeSharedRoomOperation({ account,
      operation: "discord_task_transcript_offers", roomId }, h.dependencies))
      .toMatchObject({ schema: "helix.native_discord_task_transcript_offers.v1",
        room_id: roomId, task_identity_included: false,
        offers: [{ offer_id: "discord_task_share:exact" }] });
    expect(h.connection.listDiscordTaskTranscriptOffers)
      .toHaveBeenCalledWith(account, roomId);
    const offerId = "discord_task_share:exact";
    expect(await runNativeSharedRoomOperation({ account,
      operation: "discord_task_transcript_revoke", roomId,
      request: { offer_id: offerId } }, h.dependencies))
      .toMatchObject({ schema: "helix.native_discord_task_transcript_offer_revoke.v1",
        room_id: roomId, revoked: true, minecraft_action_granted: false });
    expect(h.connection.revokeDiscordTaskTranscriptOffer)
      .toHaveBeenCalledWith(account, roomId, offerId);
    expect(h.assertAccount).toHaveBeenCalledTimes(4);
  });
  it("rechecks the account before delivering a hosted Minecraft context", async () => {
    const h = harness(); const roomId = "shared_realtime_room:test";
    const bindingId = "room_source_binding:test";
    await expect(runNativeSharedRoomOperation({ account, operation: "source_context_read",
      roomId, request: { binding_id: bindingId } }, h.dependencies))
      .resolves.toEqual(h.receipt);
    expect(h.connection.readHostedMinecraftContext)
      .toHaveBeenCalledWith(account, roomId, bindingId);
    expect(h.assertAccount).toHaveBeenCalledTimes(2);
  });
  it("passes the native-checked GPT Live session and call to ticket issuance", async () => {
    const h = harness(); const roomId = "shared_realtime_room:test";
    const exactSession = { realtime_session_id: "realtime:owner",
      provider_call_ref: "provider-call:owner" };
    await expect(runNativeSharedRoomOperation({ account,
      operation: "discord_voice_bridge_ticket", roomId, request: exactSession },
    h.dependencies)).resolves.toEqual(h.receipt);
    expect(h.connection.issueDiscordVoiceBridgeTicket)
      .toHaveBeenCalledWith(account, roomId, exactSession);
    expect(h.assertAccount).toHaveBeenCalledTimes(2);
  });
  it("rechecks the owner account before returning reservation authority", async () => {
    const h = harness(); const roomId = "shared_realtime_room:test";
    const request = { allowance_id: "stt_allowance:test", reservation: {
      segmentId: "segment:test" } };
    await expect(runNativeSharedRoomOperation({ account,
      operation: "discord_isolated_stt_current", roomId, request },
    h.dependencies)).resolves.toMatchObject({
      schema: "helix.native_discord_isolated_stt_current.v1",
      room_id: roomId, current: true });
    expect(h.connection.checkIsolatedSpeechReservation)
      .toHaveBeenCalledWith(account, roomId, request);
    expect(h.assertAccount).toHaveBeenCalledTimes(2);
    await expect(runNativeSharedRoomOperation({ account,
      operation: "discord_isolated_stt_dispatch_claim", roomId, request },
    h.dependencies)).resolves.toMatchObject({
      schema: "helix.native_discord_isolated_stt_dispatch_claim.v1",
      room_id: roomId, claimed: true });
    expect(h.connection.claimIsolatedSpeechDispatch)
      .toHaveBeenCalledWith(account, roomId, request);
    expect(h.assertAccount).toHaveBeenCalledTimes(4);
    await expect(runNativeSharedRoomOperation({ account,
      operation: "discord_isolated_stt_publication_current", roomId, request },
    h.dependencies)).resolves.toMatchObject({
      schema: "helix.native_discord_isolated_stt_publication_current.v1",
      room_id: roomId, current: true });
    expect(h.connection.checkIsolatedSpeechPublication)
      .toHaveBeenCalledWith(account, roomId, request);
    expect(h.assertAccount).toHaveBeenCalledTimes(6);
    await expect(runNativeSharedRoomOperation({ account,
      operation: "discord_isolated_stt_publication_claim", roomId, request },
    h.dependencies)).resolves.toMatchObject({
      schema: "helix.native_discord_isolated_stt_publication_claim.v1",
      room_id: roomId, claimed: true });
    expect(h.connection.claimIsolatedSpeechPublication)
      .toHaveBeenCalledWith(account, roomId, request);
    expect(h.assertAccount).toHaveBeenCalledTimes(8);
  });
  it("rechecks the owner account around the exact own-key allowance activation", async () => {
    const h = harness(); const roomId = "shared_realtime_room:test";
    const request = { allowance_id: "stt_allowance:exact",
      invitation_id: "discord_voice:exact",
      contract_request_id: "contract:exact",
      contract_review_revision: "revision:exact" };
    await expect(runNativeSharedRoomOperation({ account,
      operation: "discord_isolated_stt_activate", roomId, request },
    h.dependencies)).resolves.toMatchObject({
      schema: "helix.native_discord_isolated_stt_activation.v1",
      room_id: roomId, activated: true });
    expect(h.connection.activateOwnKeyIsolatedSpeech)
      .toHaveBeenCalledWith(account, roomId, request);
    expect(h.assertAccount).toHaveBeenCalledTimes(2);
  });
  it("withholds a completed join after policy revocation and reports uncertainty", async () => {
    const h = harness(); h.assertAccount.mockResolvedValueOnce().mockRejectedValueOnce(new Error("revoked"));
    await expect(runNativeSharedRoomOperation({ account, operation: "join" }, h.dependencies)).rejects.toMatchObject({ code: "room_connection_changed", outcomeUnknown: true });
    expect(h.connection.disconnectFor).toHaveBeenCalledWith(account);
  });
  it("withholds an old receipt without disconnecting a replacement grant", async () => {
    const h = harness(); h.connection.generationFor.mockReturnValueOnce(1).mockReturnValueOnce(2);
    await expect(runNativeSharedRoomOperation({ account, operation: "list" }, h.dependencies)).rejects.toMatchObject({ code: "room_connection_changed", outcomeUnknown: false });
    expect(h.connection.disconnectFor).not.toHaveBeenCalled();
  });
  it("rejects an authority changed during the remote operation", async () => {
    const h = harness(); h.getter.mockReturnValueOnce(h.connection as unknown as NativeSharedLiveRoomConnection).mockReturnValueOnce({} as NativeSharedLiveRoomConnection);
    await expect(runNativeSharedRoomOperation({ account, operation: "inspect" }, h.dependencies)).rejects.toMatchObject({ code: "room_connection_changed" });
  });
});

describe("native room local account admission", () => {
  it("uses current session and policy for the captured profile", async () => {
    await expect(assertNativeSharedRoomAccount(account)).resolves.toBeUndefined();
    expect(accountStore.getAccountSessionById).toHaveBeenCalledWith("session-a");
    expect(accountStore.getAccountCapabilityPolicy).toHaveBeenCalledWith("session-a");
  });
  it.each([null, { profile: { profile_id: "profile-b" } }])("rejects missing or replaced sessions %#", async session => {
    accountStore.getAccountSessionById.mockResolvedValue(session);
    await expect(assertNativeSharedRoomAccount(account)).rejects.toMatchObject({ code: "room_local_account_unavailable" });
  });
  it.each([
    { feature_flags: [], locked_features: [] },
    { feature_flags: ["shared_realtime_rooms"], locked_features: ["shared_realtime_rooms"] },
  ])("rejects unavailable or locked room policy %#", async policy => {
    accountStore.getAccountCapabilityPolicy.mockResolvedValue(policy);
    await expect(assertNativeSharedRoomAccount(account)).rejects.toMatchObject({ code: "room_account_policy_blocked" });
  });
});
