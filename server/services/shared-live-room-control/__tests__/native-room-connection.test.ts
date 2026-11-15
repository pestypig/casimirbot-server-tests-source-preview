import { describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import type { HelixAgentAccessTokenVerifier } from "../../../auth/helix-agent-principal";
import { HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE, HELIX_SHARED_LIVE_ROOM_READ_SCOPE,
  HELIX_SHARED_LIVE_ROOM_SOURCE_MANAGE_SCOPE } from "@shared/contracts/helix-shared-live-room-agent.v1";
import { NativeSharedLiveRoomConnection } from "../native-room-connection";
import { ownerNodeRef, verifyOwnerNodeRequest } from "../owner-node-proof";
import { nativeHostedRoomAttachmentSchema } from "@shared/helix-native-hosted-room-mission";
import { hostedInterpreterKeyProofBytes } from "../hosted-interpreter-key-challenge";

const account = { profileId: "profile-a", sessionId: "session-a" };
const token = "synthetic-room-access-token-123456";
const roomId = "shared_realtime_room:test-room";
const interpreterRoomId = "shared_realtime_room:11111111-1111-4111-8111-111111111111";
const invite = `helix_live_${"a".repeat(32)}`;
const receipt = (operation = "list", fields = {}) => ({
  schema: `helix.shared_live_room.${operation}_receipt.v1`, operation: `room.${operation}`,
  ok: true, reentry_required: true, answer_authority: false, assistant_answer: false,
  terminal_eligible: false, raw_content_included: false,
  ...(operation === "list" ? { rooms: [] } : { room: { room_id: roomId } }), ...fields,
});
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const harness = () => {
  let now = Date.parse("2026-09-25T13:00:00Z");
  const verify = vi.fn(async () => ({ issuer: "https://issuer.test", subject: "subject-a", tenantId: "tenant-a",
    scopes: new Set<string>([HELIX_SHARED_LIVE_ROOM_READ_SCOPE, HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE]),
    expiresAt: "2026-09-25T14:00:00Z", claims: {} }));
  const verifier: HelixAgentAccessTokenVerifier = { verify, audience: () => "https://rooms.test/mcp",
    authorizationServer: () => "https://issuer.test", providerAlias: () => "auth0" };
  const request = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response(receipt()));
  const connection = new NativeSharedLiveRoomConnection({ origin: "https://rooms.test", verifier, fetch: request, now: () => now });
  return { connection, request, verify, verifier, advance: () => { now += 3600001; } };
};

describe("private native room connection", () => {
  it("exposes only the current owner account to internal exact-task bridges", async () => {
    const h = harness();
    expect(h.connection.currentAccountForProfile(account.profileId)).toBeNull();
    await h.connection.connect(account, token);
    expect(h.connection.currentAccountForProfile("profile:other")).toBeNull();
    expect(h.connection.currentAccountForProfile(account.profileId)).toEqual(account);
    h.advance();
    expect(h.connection.currentAccountForProfile(account.profileId)).toBeNull();
  });
  it("checks one companion segment without exporting words or speaker identity", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const input = { participantId: "participant:friend",
      segmentId: `segment:${"b".repeat(64)}`,
      threadId: `helix-ask:room:${interpreterRoomId}`,
      runtimeAgentProvider: "codex" as const };
    const base = { api_version: "v1", ok: true,
      room: { room_id: interpreterRoomId }, reentry_required: true,
      answer_authority: false, assistant_answer: false,
      terminal_eligible: false, audio_connected: false,
      model_input: false, raw_content_included: false,
      speaker_identity_included: false, dispatch_authority: false,
      minecraft_action_granted: false };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toContain(`/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/discord-companion/segment-current`);
      expect(JSON.parse(String(init?.body))).toEqual({
        participant_id: input.participantId,
        segment_id: input.segmentId,
        thread_id: input.threadId,
        runtime_agent_provider: "codex",
      });
      return response({ ...base,
        schema: "helix.discord_companion_segment_current.v1",
        operation: "room.discord_companion.segment_current", current: true });
    });
    await expect(h.connection.checkDiscordCompanionSegment(
      account, interpreterRoomId, input)).resolves.toBe(true);
    const firstKey = new Headers(h.request.mock.calls.at(-1)?.[1]?.headers).get("Idempotency-Key");
    expect(firstKey).toMatch(/^companion-segment-current:[0-9a-f]{64}$/u);
    const taskRef = "codex://threads/22222222-2222-4222-8222-222222222222";
    h.request.mockImplementationOnce(async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        task_ref: taskRef, segment_id: input.segmentId });
      return response({ ...base,
        schema: "helix.discord_companion_segment_current.v1",
        operation: "room.discord_companion.segment_current", current: true });
    });
    await expect(h.connection.checkDiscordCompanionSegment(account,
      interpreterRoomId, { ...input, taskRef })).resolves.toBe(true);
    const taskKey = new Headers(h.request.mock.calls.at(-1)?.[1]?.headers).get("Idempotency-Key");
    expect(taskKey).toMatch(/^companion-segment-current:[0-9a-f]{64}$/u);
    expect(taskKey).not.toBe(firstKey);
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_companion_segment_current.v1",
      operation: "room.discord_companion.segment_current", current: false,
      speaker_identity_included: true }));
    await expect(h.connection.checkDiscordCompanionSegment(
      account, interpreterRoomId, input)).rejects.toThrow();
    expect(new Headers(h.request.mock.calls.at(-1)?.[1]?.headers).get("Idempotency-Key")).toBe(firstKey);
    await expect(h.connection.checkDiscordCompanionSegment(account,
      interpreterRoomId, { ...input, threadId: "helix-ask:room:wrong" }))
      .rejects.toThrow();
  });
  it("sends only an opaque selected-task offer to the hosted room", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const offerId = `discord_task_share:${"a".repeat(32)}`;
    const input = { invitationId: "discord_voice:22222222-2222-4222-8222-222222222222",
      selectionRef: "native_room_selection:33333333-3333-4333-8333-333333333333",
      selectionRevision: 3, expiresAt: "2026-09-25T13:05:00.000Z" };
    const base = { api_version: "v1", ok: true,
      room: { room_id: interpreterRoomId }, reentry_required: true,
      answer_authority: false, assistant_answer: false,
      terminal_eligible: false, audio_connected: false,
      model_input: false, raw_content_included: false,
      task_identity_included: false, dispatch_authority: false,
      minecraft_action_granted: false };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toContain(`/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/discord-task-transcript-offers`);
      expect(JSON.parse(String(init?.body))).toEqual({
        invitation_id: input.invitationId,
        selection_ref: input.selectionRef,
        selection_revision: input.selectionRevision,
        expires_at: input.expiresAt });
      return response({ ...base,
        schema: "helix.discord_task_transcript_offer.v1",
        operation: "room.discord_task_transcript.stage",
        offer_id: offerId, invitation_id: input.invitationId,
        selection_ref: input.selectionRef,
        selection_revision: input.selectionRevision,
        expires_at: input.expiresAt });
    });
    const staged = await h.connection.stageDiscordTaskTranscriptOffer(
      account, interpreterRoomId, input);
    expect(staged).toMatchObject({ offerId, selectionRef: input.selectionRef });
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toContain(`/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/discord-task-transcript-offers`);
      expect(init?.method).toBe("GET");
      return response({ ...base,
        schema: "helix.discord_task_transcript_offer_list.v1",
        operation: "room.discord_task_transcript.list",
        offers: [{ offer_id: offerId, invitation_id: input.invitationId,
          selection_ref: input.selectionRef,
          selection_revision: input.selectionRevision,
          expires_at: input.expiresAt }] });
    });
    expect(await h.connection.listDiscordTaskTranscriptOffers(
      account, interpreterRoomId)).toMatchObject([{
      offer_id: offerId, selection_ref: input.selectionRef }]);
    const speaker = { segmentId: `segment:${"b".repeat(64)}`,
      roomId: interpreterRoomId, invitationId: input.invitationId,
      workerId: "worker:exact", realtimeSessionId: "realtime:exact",
      discordUserId: "123456789012345678" };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toContain(`/discord-task-transcript-offers/${encodeURIComponent(offerId)}/segment-current`);
      expect(JSON.parse(String(init?.body))).toEqual({ speaker });
      expect(new Headers(init?.headers).get("Idempotency-Key"))
        .toMatch(/^task-share-segment-current:[0-9a-f]{64}$/u);
      return response({ ...base,
        schema: "helix.discord_task_transcript_segment_current.v1",
        operation: "room.discord_task_transcript.segment_current",
        offer_id: offerId, current: true,
        selection_ref: input.selectionRef,
        selection_revision: input.selectionRevision,
        speaker_participant_id: "participant:friend" });
    });
    expect(await h.connection.checkDiscordTaskTranscriptSegment(
      account, interpreterRoomId, offerId, speaker)).toEqual({
      current: true, selectionRef: input.selectionRef,
      selectionRevision: input.selectionRevision,
      speakerParticipantId: "participant:friend" });
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toContain(`/discord-task-transcript-offers/${encodeURIComponent(offerId)}/revoke`);
      expect(JSON.parse(String(init?.body))).toEqual({ revoke: true });
      return response({ ...base,
        schema: "helix.discord_task_transcript_offer_revoke.v1",
        operation: "room.discord_task_transcript.revoke",
        offer_id: offerId, revoked: true });
    });
    expect(await h.connection.revokeDiscordTaskTranscriptOffer(
      account, interpreterRoomId, offerId)).toBe(true);
  });
  it("keeps hosted Discord speaker review bound to the OAuth room and exact claim", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const base = { api_version: "v1", ok: true,
      room: { room_id: interpreterRoomId }, reentry_required: true,
      answer_authority: false, assistant_answer: false,
      terminal_eligible: false, audio_connected: false,
      model_input: false, raw_content_included: false };
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_speaker_availability.v1",
      operation: "room.discord_speaker.availability", invitations: [] }));
    await expect(h.connection.listDiscordSpeakerAvailability(account, interpreterRoomId))
      .resolves.toMatchObject({ invitations: [] });
    const invitationId = "discord_voice:22222222-2222-4222-8222-222222222222";
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toContain(`/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/discord-speaker-links/challenges`);
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
      expect(JSON.parse(String(init?.body))).toEqual({ invitation_id: invitationId });
      return response({ ...base, schema: "helix.discord_speaker_stage.v1",
        operation: "room.discord_speaker.stage", claim_code: "a".repeat(32),
        challenge_id: "discord_room_speaker_challenge:33333333-3333-4333-8333-333333333333",
        expires_at: "2026-09-25T13:05:00Z" });
    });
    await expect(h.connection.stageDiscordSpeakerLink(account, interpreterRoomId,
      invitationId)).resolves.toMatchObject({ claim_code: "a".repeat(32) });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_speaker_reviews.v1",
      operation: "room.discord_speaker.reviews", pending: [] }));
    await expect(h.connection.listDiscordSpeakerReviews(account, interpreterRoomId))
      .resolves.toMatchObject({ pending: [] });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_speaker_approval.v1",
      operation: "room.discord_speaker.approve", link_id: "link:exact",
      expires_at: "2026-09-25T14:00:00Z",
      minecraft_action_granted: false }));
    await expect(h.connection.approveDiscordSpeakerReview(account, interpreterRoomId,
      { challenge_id: "discord_room_speaker_challenge:33333333-3333-4333-8333-333333333333",
        participant_id: "participant:friend", discord_user_id: "123456789012345673" }))
      .resolves.toMatchObject({ minecraft_action_granted: false });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_speaker_reviews.v1",
      operation: "room.discord_speaker.reviews",
      room: { room_id: "shared_realtime_room:99999999-9999-4999-8999-999999999999" },
      pending: [] }));
    await expect(h.connection.listDiscordSpeakerReviews(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "room_response_invalid" });
  });
  it("reads only an exact hosted room's sanitized source inventory", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const source = { binding_id: "room_source_binding:11111111-1111-4111-8111-111111111111",
      room_id: interpreterRoomId, source_id: "room-source:world",
      world_id: "minecraft:fixture-world", domain_adapter: "fabric",
      status: "active", expires_at: null,
      credential_id: "private-credential-must-not-escape" };
    const body = { schema: "helix.shared_live_room.source_list_receipt.v1",
      operation: "room.source.list", ok: true, api_version: "v1",
      room_id: interpreterRoomId, bindings: [source],
      content_role: "source_binding_observation_not_assistant_answer",
      reentry_required: true, answer_authority: false,
      assistant_answer: false, terminal_eligible: false,
      raw_content_included: false };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/sources/context-inventory`);
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
      return response(body);
    });
    const inventory = await h.connection.listHostedSources(account, interpreterRoomId);
    expect(inventory).toMatchObject({ schema: "casimir.native_hosted_room_source_inventory.v1",
      room_id: interpreterRoomId, bindings: [{ binding_id: source.binding_id,
        world_id: source.world_id, status: "active" }] });
    expect(JSON.stringify(inventory)).not.toContain("private-credential");
    h.request.mockResolvedValueOnce(response({ ...body,
      bindings: [{ ...source, room_id: "shared_realtime_room:22222222-2222-4222-8222-222222222222" }] }));
    await expect(h.connection.listHostedSources(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "room_response_invalid" });
  });
  it("reads exact hosted source credential status without exposing a bearer", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    const body = { schema: "casimir.hosted_room_source_credential_status.v1",
      operation: "room.source.credential_status", ok: true,
      room_id: interpreterRoomId, binding_id: bindingId,
      source: { source_id: "source:one", world_id: "minecraft:world-one",
        domain_adapter: "minecraft.fabric_mod.v1",
        scopes: ["world_events:write", "heartbeat:write"],
        status: "active", expires_at: "2026-09-25T13:10:00.000Z",
        revoked_at: null, last_used_at: "2026-09-25T13:00:00.000Z" },
      active: true, expires_at: "2026-09-25T13:10:00.000Z",
      credential_included: false, raw_content_included: false,
      reentry_required: true, answer_authority: false,
      assistant_answer: false, terminal_eligible: false };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/sources/${encodeURIComponent(bindingId)}/credential-status`);
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
      return response(body);
    });
    const read = await h.connection.readHostedSourceCredentialStatus(
      account, interpreterRoomId, bindingId);
    expect(read).toMatchObject({ bindingId, active: true,
      expiresAtMs: Date.parse(body.expires_at),
      source: { sourceId: "source:one", worldId: "minecraft:world-one" } });
    expect(JSON.stringify(read)).not.toContain("token");
    h.request.mockResolvedValueOnce(response({ ...body,
      binding_id: "room_source_binding:other" }));
    await expect(h.connection.readHostedSourceCredentialStatus(
      account, interpreterRoomId, bindingId))
      .rejects.toMatchObject({ code: "room_response_invalid" });
  });
  it("reads exact hosted companion authority through the native room grant", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    const environmentBindingId = "environment:exact";
    const authority = {
      schema: "helix.environment_command.authority.v1",
      command_authority_id: "authority:one",
      environment_binding_id: environmentBindingId,
      room_source_binding_id: bindingId, room_id: interpreterRoomId,
      source_id: "source:one", world_id: "minecraft:world-one",
      adapter_profile_id: "minecraft.fabric_mod.v1",
      authority_profile: "world_operator", autonomy_mode: "autonomous",
      approved_categories: ["world_build"], status: "active",
      policy_version: 1, issued_at: "2026-09-25T12:00:00.000Z",
      expires_at: "2026-09-25T13:00:00.000Z", revoked_at: null,
      credential_included: false,
      content_role: "environment_command_authority_not_assistant_answer",
      answer_authority: false, assistant_answer: false,
      terminal_eligible: false, raw_content_included: false,
    };
    const memberGrant = {
      schema: "helix.environment_command.member_grant.v1",
      command_grant_id: "grant:one", command_authority_id: "authority:one",
      room_id: interpreterRoomId, participant_id: "participant:owner",
      environment_binding_id: environmentBindingId,
      subject_binding_id: null, max_authority_profile: "world_operator",
      autonomy_override: null, status: "active",
      issued_at: "2026-09-25T12:00:00.000Z",
      expires_at: "2026-09-25T13:00:00.000Z", revoked_at: null,
      content_role: "environment_command_member_grant_not_assistant_answer",
      answer_authority: false, assistant_answer: false,
      terminal_eligible: false, raw_content_included: false,
    };
    const body = {
      schema: "casimir.hosted_companion_world_authority.v1",
      operation: "room.source.companion_world_authority", ok: true,
      room_id: interpreterRoomId, binding_id: bindingId,
      environment_binding_id: environmentBindingId,
      available: true, authority, member_grant: memberGrant,
      reentry_required: true, credential_included: false,
      raw_content_included: false, answer_authority: false,
      assistant_answer: false, terminal_eligible: false,
    };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/sources/${encodeURIComponent(bindingId)}/companion-world-authority/${encodeURIComponent(environmentBindingId)}`);
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
      return response(body);
    });
    await expect(h.connection.readHostedCompanionWorldAuthority(
      account, interpreterRoomId, bindingId, environmentBindingId))
      .resolves.toMatchObject({ authority, memberGrant });
    h.request.mockResolvedValueOnce(response({ ...body,
      authority: { ...authority, room_source_binding_id: "binding:other" } }));
    await expect(h.connection.readHostedCompanionWorldAuthority(
      account, interpreterRoomId, bindingId, environmentBindingId))
      .rejects.toMatchObject({ code: "room_response_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body,
      member_grant: { ...memberGrant, room_id: "room:other" } }));
    await expect(h.connection.readHostedCompanionWorldAuthority(
      account, interpreterRoomId, bindingId, environmentBindingId))
      .rejects.toMatchObject({ code: "room_response_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body,
      available: false, member_grant: null }));
    await expect(h.connection.readHostedCompanionWorldAuthority(
      account, interpreterRoomId, bindingId, environmentBindingId))
      .rejects.toMatchObject({ code: "room_response_invalid" });
    const configured = { ...body, authority: { ...authority,
      autonomy_mode: "approved_categories" } };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/sources/${encodeURIComponent(bindingId)}/companion-world-authority/${encodeURIComponent(environmentBindingId)}`);
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": "stable-world-authority-key" });
      expect(JSON.parse(String(init?.body))).toEqual({
        expires_at: authority.expires_at });
      return response(configured);
    });
    await expect(h.connection.configureHostedCompanionWorldAuthority(
      account, interpreterRoomId, bindingId, environmentBindingId,
      authority.expires_at, "stable-world-authority-key"))
      .resolves.toMatchObject({ authority: configured.authority,
        memberGrant });
  });

  it("reads pending player sharing assertions without activation or raw identity", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    const request = { release_id: "minecraft_player_release:22222222-2222-4222-8222-222222222222",
      actor_ref: "observed_actor:0123456789abcdef01234567",
      audience: "gpt_live", requested_at: "2026-09-25T12:55:00Z",
      review_until: "2026-09-25T13:10:00Z",
      expires_at: "2026-09-26T12:55:00Z" };
    const body = { schema: "helix.minecraft_player_release_review.v1",
      operation: "room.source.player_release_requests", ok: true,
      room_id: interpreterRoomId, binding_id: bindingId,
      requests: [request], activation_available: false,
      content_role: "source_binding_observation_not_assistant_answer",
      reentry_required: true, answer_authority: false,
      assistant_answer: false, terminal_eligible: false,
      raw_content_included: false };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/sources/${encodeURIComponent(bindingId)}/player-release-requests`);
      expect(init?.method).toBe("GET");
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
      return response(body);
    });
    expect((await h.connection.listHostedMinecraftPlayerReleaseRequests(
      account, interpreterRoomId, bindingId)).requests).toEqual([request]);
    h.request.mockResolvedValueOnce(response({ ...body, activation_available: true }));
    await expect(h.connection.listHostedMinecraftPlayerReleaseRequests(
      account, interpreterRoomId, bindingId))
      .rejects.toMatchObject({ code: "room_response_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body, requests: [{ ...request,
      player_uuid: "private-uuid" }] }));
    await expect(h.connection.listHostedMinecraftPlayerReleaseRequests(
      account, interpreterRoomId, bindingId))
      .rejects.toMatchObject({ code: "room_response_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body,
      room_id: "shared_realtime_room:other" }));
    await expect(h.connection.listHostedMinecraftPlayerReleaseRequests(
      account, interpreterRoomId, bindingId))
      .rejects.toMatchObject({ code: "room_response_invalid" });
  });
  it("reads only a current exact-audience player release for the bound source", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    const actorRef = "observed_actor:0123456789abcdef01234567";
    const release = { release_id: "minecraft_player_release:22222222-2222-4222-8222-222222222222",
      expires_at: "2026-09-25T13:30:00Z" };
    const body = { schema: "helix.minecraft_player_release_current.v1",
      operation: "room.source.player_release_current", ok: true,
      room_id: interpreterRoomId, binding_id: bindingId, actor_ref: actorRef,
      audience: "paired_codex", release, available: true,
      content_role: "source_binding_observation_not_assistant_answer",
      reentry_required: true, answer_authority: false,
      assistant_answer: false, terminal_eligible: false,
      raw_content_included: false };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/sources/${encodeURIComponent(bindingId)}/player-release-current?actor_ref=${encodeURIComponent(actorRef)}&audience=paired_codex`);
      expect(init?.method).toBe("GET");
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
      return response(body);
    });
    expect((await h.connection.readHostedMinecraftPlayerReleaseCurrent(
      account, interpreterRoomId, bindingId, actorRef, "paired_codex")).release).toEqual(release);
    for (const invalid of [
      { ...body, audience: "responses" },
      { ...body, actor_ref: "observed_actor:ffffffffffffffffffffffff" },
      { ...body, release: { ...release, expires_at: "2026-09-25T12:59:00Z" } },
      { ...body, release: { ...release, player_uuid: "private" } },
    ]) {
      h.request.mockResolvedValueOnce(response(invalid));
      await expect(h.connection.readHostedMinecraftPlayerReleaseCurrent(
        account, interpreterRoomId, bindingId, actorRef, "paired_codex"))
        .rejects.toMatchObject({ code: "room_response_invalid" });
    }
  });
  it("reads only a fresh bounded context for the exact hosted source", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    const item = { ref: "snapshot:current", summary: "Measured Minecraft state: player at 4, 70, 9",
      observed_at_ms: Date.parse("2026-09-25T12:59:30Z"),
      source_id: "source:room-ingress:current",
      world_id: "minecraft:fixture-world", source_tick: 100,
      player_refs: ["observed_actor:aaaaaaaaaaaaaaaaaaaaaaaa"],
      player_evidence: [{
        player_ref: "observed_actor:aaaaaaaaaaaaaaaaaaaaaaaa",
        snapshot_ref: "snapshot:current", source_tick: 100,
        observed_at_ms: Date.parse("2026-09-25T12:59:30Z"),
        event_refs: [],
      }],
      evidence_refs: ["room_source_request:current", "snapshot:current"] };
    const body = { schema: "casimir.hosted_room_minecraft_context.v1",
      operation: "room.source.context", ok: true, reentry_required: true,
      room_id: interpreterRoomId, binding_id: bindingId, available: true,
      world_id: "minecraft:fixture-world",
      context: item, content_role: "protected_observation_not_assistant_answer",
      answer_authority: false, assistant_answer: false,
      terminal_eligible: false, raw_content_included: false };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/sources/${encodeURIComponent(bindingId)}/context`);
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
      return response(body);
    });
    expect((await h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).context).toEqual(item);
    h.request.mockImplementationOnce(async (url) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/sources/${encodeURIComponent(bindingId)}/context?audience=gpt_live`);
      return response({ ...body, requested_audience: "gpt_live" });
    });
    expect((await h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId, "gpt_live")).context).toEqual(item);
    h.request.mockResolvedValueOnce(response({ ...body,
      requested_audience: "paired_codex" }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId, "gpt_live"))
      .rejects.toMatchObject({ code: "room_context_audience_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body, world_id: null }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).rejects.toMatchObject({ code: "room_context_availability_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body, context: {
      ...item, player_evidence: [{ ...item.player_evidence[0],
        player_ref: "observed_actor:bbbbbbbbbbbbbbbbbbbbbbbb" }],
    } }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).rejects.toMatchObject({ code: "room_context_player_evidence_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body, context: {
      ...item, world_id: "minecraft:other-world",
    } }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).rejects.toMatchObject({ code: "room_context_availability_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body, context: {
      ...item, source_tick: -1,
    } }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).rejects.toMatchObject({ code: "room_context_shape_source_tick_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body, room_id: roomId }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).rejects.toMatchObject({ code: "room_context_identity_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body, context: {
      ...item, player_refs: ["not a safe actor ref"],
    } }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).rejects.toMatchObject({ code: "room_context_shape_player_refs_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body, context: {
      ...item, observed_at_ms: item.observed_at_ms - 300_000,
    } }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).rejects.toMatchObject({ code: "room_context_freshness_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body,
      operation: "room.source.other" }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).rejects.toMatchObject({ code: "room_context_envelope_identity_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body,
      raw_content_included: true }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).rejects.toMatchObject({ code: "room_context_envelope_raw_content_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body,
      answer_authority: true }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).rejects.toMatchObject({ code: "room_context_envelope_authority_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body, context: {
      ...item, summary: "x".repeat(281),
    } }));
    await expect(h.connection.readHostedMinecraftContext(account,
      interpreterRoomId, bindingId)).rejects.toMatchObject({ code: "room_context_shape_summary_invalid" });
  });
  it("accepts a signed bridge ticket when the site clock is 20 seconds ahead", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const body = { schema: "helix.discord_voice_bridge_ticket.v1", api_version: "v1",
      ok: true, operation: "room.discord_voice.bridge_ticket", room: { room_id: interpreterRoomId },
      reentry_required: true, answer_authority: false, assistant_answer: false,
      terminal_eligible: false, audio_connected: false, model_input: false,
      raw_content_included: false,
      invitation_id: "discord_voice:11111111-1111-4111-8111-111111111111",
      personal_contract_audio_approved: true,
      websocket_url: "wss://voice.test/voice-bridge",
      ticket: `${"a".repeat(120)}.${"b".repeat(43)}`,
      expires_at: "2026-09-25T13:00:50.000Z" };
    h.request.mockResolvedValueOnce(response(body));
    await expect(h.connection.issueDiscordVoiceBridgeTicket(account, interpreterRoomId))
      .resolves.toEqual(body);
    const exactSession = { realtime_session_id: "realtime:owner-test",
      provider_call_ref: "provider-call:owner-test" };
    h.request.mockResolvedValueOnce(response({ ...body, ...exactSession }));
    await expect(h.connection.issueDiscordVoiceBridgeTicket(account, interpreterRoomId, exactSession))
      .resolves.toMatchObject(exactSession);
    h.request.mockResolvedValueOnce(response(body));
    await expect(h.connection.issueDiscordVoiceBridgeTicket(account, interpreterRoomId, exactSession))
      .rejects.toMatchObject({ code: "discord_voice_ticket_session_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body, websocket_url: "https://voice.test/voice-bridge" }));
    await expect(h.connection.issueDiscordVoiceBridgeTicket(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "discord_voice_ticket_schema_invalid" });
  });
  it("reads an exact managed voice binding without issuing a worker ticket", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const body = { schema: "helix.discord_voice_managed_binding.v1",
      api_version: "v1", ok: true,
      operation: "room.discord_voice.managed_binding",
      room: { room_id: interpreterRoomId }, reentry_required: true,
      answer_authority: false, assistant_answer: false,
      terminal_eligible: false, audio_connected: false, model_input: false,
      raw_content_included: false,
      invitation_id: "discord_voice:11111111-1111-4111-8111-111111111111",
      contract_request_id: "22222222-2222-4222-8222-222222222222",
      contract_review_revision: "a".repeat(64),
      contract_task_ref: "task:exact-123", contract_device_ref: "device:exact-123",
      lease_until: "2026-09-25T13:01:00.000Z" };
    h.request.mockResolvedValueOnce(response(body));
    await expect(h.connection.inspectDiscordVoiceManagedBinding(account,
      interpreterRoomId)).resolves.toEqual(body);
    h.request.mockResolvedValueOnce(response({ ...body,
      contract_request_id: "other" }));
    await expect(h.connection.inspectDiscordVoiceManagedBinding(account,
      interpreterRoomId)).rejects.toMatchObject({
        code: "discord_voice_managed_binding_invalid" });
    h.request.mockResolvedValueOnce(response({ ...body,
      lease_until: "2026-09-25T12:59:00.000Z" }));
    await expect(h.connection.inspectDiscordVoiceManagedBinding(account,
      interpreterRoomId)).rejects.toMatchObject({
        code: "discord_voice_managed_binding_invalid" });
  });
  it("checks one funded speech reservation through the owner's exact room", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const reservation = {
      roomId: interpreterRoomId,
      invitationId: "discord_voice:22222222-2222-4222-8222-222222222222",
      workerId: "worker:exact", realtimeSessionId: "realtime:exact",
      providerCallRef: "provider:exact", discordUserId: "123456789012345678",
      segmentId: `segment:${"a".repeat(64)}`,
      reservationId: `stt-reservation:${"a".repeat(64)}`,
      expiresAtMs: Date.parse("2026-09-25T13:00:20Z"), newlyReserved: true,
    };
    const request = { allowance_id: "stt_allowance:33333333-3333-4333-8333-333333333333",
      reservation };
    const base = { api_version: "v1", ok: true,
      schema: "helix.discord_isolated_stt_current.v1",
      operation: "room.discord_voice.isolated_stt_current",
      room: { room_id: interpreterRoomId }, reentry_required: true,
      answer_authority: false, assistant_answer: false,
      terminal_eligible: false, raw_content_included: false,
      audio_connected: false, model_input: false };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/discord-voice/isolated-stt/current`);
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
      expect(JSON.parse(String(init?.body))).toEqual(request);
      return response({ ...base, current: true });
    });
    await expect(h.connection.checkIsolatedSpeechReservation(account,
      interpreterRoomId, request)).resolves.toBe(true);
    h.request.mockResolvedValueOnce(response({ ...base, current: false }));
    await expect(h.connection.checkIsolatedSpeechReservation(account,
      interpreterRoomId, request)).resolves.toBe(false);
    h.request.mockResolvedValueOnce(response({ ...base, current: "true" }));
    await expect(h.connection.checkIsolatedSpeechReservation(account,
      interpreterRoomId, request)).rejects.toMatchObject({ code: "room_response_invalid" });
    h.request.mockResolvedValueOnce(response({ ...base, current: true,
      room: { room_id: roomId } }));
    await expect(h.connection.checkIsolatedSpeechReservation(account,
      interpreterRoomId, request)).rejects.toMatchObject({ code: "room_response_invalid" });
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/discord-voice/isolated-stt/claim-dispatch`);
      expect(JSON.parse(String(init?.body))).toEqual(request);
      return response({ ...base,
        schema: "helix.discord_isolated_stt_dispatch_claim.v1",
        operation: "room.discord_voice.isolated_stt_dispatch_claim", claimed: true });
    });
    await expect(h.connection.claimIsolatedSpeechDispatch(account,
      interpreterRoomId, request)).resolves.toBe(true);
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_isolated_stt_dispatch_claim.v1",
      operation: "room.discord_voice.isolated_stt_dispatch_claim", claimed: "true" }));
    await expect(h.connection.claimIsolatedSpeechDispatch(account,
      interpreterRoomId, request)).rejects.toMatchObject({ code: "room_response_invalid" });
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/discord-voice/isolated-stt/publication-current`);
      expect(JSON.parse(String(init?.body))).toEqual(request);
      return response({ ...base,
        schema: "helix.discord_isolated_stt_publication_current.v1",
        operation: "room.discord_voice.isolated_stt_publication_current", current: true });
    });
    await expect(h.connection.checkIsolatedSpeechPublication(account,
      interpreterRoomId, request)).resolves.toEqual({ current: true, speaker: null });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_isolated_stt_publication_current.v1",
      operation: "room.discord_voice.isolated_stt_publication_current", current: true,
      speaker: { link_id: "discord_room_speaker_link:11111111-1111-4111-8111-111111111111",
        participant_id: "participant:friend" }, minecraft_action_granted: false }));
    await expect(h.connection.checkIsolatedSpeechPublication(account,
      interpreterRoomId, request)).resolves.toEqual({ current: true,
        speaker: { link_id: "discord_room_speaker_link:11111111-1111-4111-8111-111111111111",
          participant_id: "participant:friend" } });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_isolated_stt_publication_current.v1",
      operation: "room.discord_voice.isolated_stt_publication_current", current: "true" }));
    await expect(h.connection.checkIsolatedSpeechPublication(account,
      interpreterRoomId, request)).rejects.toMatchObject({ code: "room_response_invalid" });
    const speakerScope = { segmentId: request.reservation.segmentId,
      roomId: interpreterRoomId, invitationId: request.reservation.invitationId,
      workerId: request.reservation.workerId,
      realtimeSessionId: request.reservation.realtimeSessionId,
      discordUserId: request.reservation.discordUserId };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/discord-voice/isolated-stt/speaker-current`);
      expect(JSON.parse(String(init?.body))).toEqual({ speaker: speakerScope });
      return response({ ...base,
        schema: "helix.discord_isolated_speaker_current.v1",
        operation: "room.discord_voice.isolated_speaker_current", current: true,
        speaker: { link_id: "discord_room_speaker_link:11111111-1111-4111-8111-111111111111",
          participant_id: "participant:friend" }, minecraft_action_granted: false });
    });
    await expect(h.connection.checkIsolatedSpeakerCurrent(account,
      interpreterRoomId, speakerScope)).resolves.toEqual({ current: true,
        speaker: { link_id: "discord_room_speaker_link:11111111-1111-4111-8111-111111111111",
          participant_id: "participant:friend" } });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_isolated_speaker_current.v1",
      operation: "room.discord_voice.isolated_speaker_current", current: false,
      speaker: null, minecraft_action_granted: false }));
    await expect(h.connection.checkIsolatedSpeakerCurrent(account,
      interpreterRoomId, speakerScope)).resolves.toEqual({ current: false,
        speaker: null });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_isolated_speaker_current.v1",
      operation: "room.discord_voice.isolated_speaker_current", current: true,
      speaker: null, minecraft_action_granted: false }));
    await expect(h.connection.checkIsolatedSpeakerCurrent(account,
      interpreterRoomId, speakerScope)).rejects.toMatchObject({ code: "room_response_invalid" });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_isolated_stt_publication_current.v1",
      operation: "room.discord_voice.isolated_stt_publication_current", current: false,
      speaker: { link_id: "discord_room_speaker_link:11111111-1111-4111-8111-111111111111",
        participant_id: "participant:friend" } }));
    await expect(h.connection.checkIsolatedSpeechPublication(account,
      interpreterRoomId, request)).rejects.toMatchObject({ code: "room_response_invalid" });
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/discord-voice/isolated-stt/claim-publication`);
      expect(JSON.parse(String(init?.body))).toEqual(request);
      return response({ ...base,
        schema: "helix.discord_isolated_stt_publication_claim.v1",
        operation: "room.discord_voice.isolated_stt_publication_claim", claimed: true });
    });
    await expect(h.connection.claimIsolatedSpeechPublication(account,
      interpreterRoomId, request)).resolves.toEqual({ claimed: true, speaker: null });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_isolated_stt_publication_claim.v1",
      operation: "room.discord_voice.isolated_stt_publication_claim", claimed: true,
      speaker: { link_id: "discord_room_speaker_link:11111111-1111-4111-8111-111111111111",
        participant_id: "participant:friend" }, minecraft_action_granted: false }));
    await expect(h.connection.claimIsolatedSpeechPublication(account,
      interpreterRoomId, request)).resolves.toEqual({ claimed: true,
        speaker: { link_id: "discord_room_speaker_link:11111111-1111-4111-8111-111111111111",
          participant_id: "participant:friend" } });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_isolated_stt_publication_claim.v1",
      operation: "room.discord_voice.isolated_stt_publication_claim", claimed: true,
      speaker: { link_id: "unreviewed:forged", participant_id: "participant:friend" } }));
    await expect(h.connection.claimIsolatedSpeechPublication(account,
      interpreterRoomId, request)).rejects.toMatchObject({ code: "room_response_invalid" });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_isolated_stt_publication_claim.v1",
      operation: "room.discord_voice.isolated_stt_publication_claim", claimed: true,
      minecraft_action_granted: true }));
    await expect(h.connection.claimIsolatedSpeechPublication(account,
      interpreterRoomId, request)).rejects.toMatchObject({ code: "room_response_invalid" });
    h.request.mockResolvedValueOnce(response({ ...base,
      schema: "helix.discord_isolated_stt_publication_claim.v1",
      operation: "room.discord_voice.isolated_stt_publication_claim", claimed: "true" }));
    await expect(h.connection.claimIsolatedSpeechPublication(account,
      interpreterRoomId, request)).rejects.toMatchObject({ code: "room_response_invalid" });
  });
  it("activates only an exact reviewed own-key allowance without a provider call", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const exact = { allowance_id: "stt_allowance:11111111-1111-4111-8111-111111111111",
      invitation_id: "discord_voice:22222222-2222-4222-8222-222222222222",
      contract_request_id: "33333333-3333-4333-8333-333333333333",
      contract_review_revision: "a".repeat(64) };
    const base = { api_version: "v1", ok: true,
      schema: "helix.discord_isolated_stt_activation.v1",
      operation: "room.discord_voice.isolated_stt_activate",
      room: { room_id: interpreterRoomId }, reentry_required: true,
      answer_authority: false, assistant_answer: false,
      terminal_eligible: false, raw_content_included: false,
      audio_connected: false, model_input: false,
      provider_call_sent: false, minecraft_action_granted: false };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/discord-voice/isolated-stt/activate-own-key`);
      expect(JSON.parse(String(init?.body))).toEqual(exact);
      return response({ ...base, activated: true });
    });
    await expect(h.connection.activateOwnKeyIsolatedSpeech(account,
      interpreterRoomId, exact)).resolves.toBe(true);
    h.request.mockResolvedValueOnce(response({ ...base, activated: true,
      provider_call_sent: true }));
    await expect(h.connection.activateOwnKeyIsolatedSpeech(account,
      interpreterRoomId, exact)).rejects.toMatchObject({ code: "room_response_invalid" });
  });
  it("reads only the exact hosted interpreter status through the owner's OAuth connection", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/interpreter-status`);
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
      return response({ schema: "helix.shared_live_room.interpreter_status.v1", api_version: "v1",
        ok: true, operation: "room.interpreter.status", room: { room_id: interpreterRoomId },
        session: null, reentry_required: true, answer_authority: false,
        assistant_answer: false, terminal_eligible: false, raw_content_included: false });
    });
    expect(await h.connection.readInterpreterStatus(account, interpreterRoomId))
      .toMatchObject({ room: { room_id: interpreterRoomId }, session: null });
  });
  it("reads attributed evaluation replies without accepting provider session IDs in member history", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const requestId = "room_interpreter_turn:11111111-1111-4111-8111-111111111111";
    const turn = { schema: "helix.room_interpreter_evaluation_status.v1",
      request_id: requestId, first_request_id: null, room_id: interpreterRoomId,
      interpreter_session_id: "room_interpreter:11111111-1111-4111-8111-111111111111",
      generation: 2, turn_ordinal: 1, requested_by_participant_id:
        "shared_realtime_participant:11111111-1111-4111-8111-111111111111",
      trigger_message_id: "room_message:11111111-1111-4111-8111-111111111111",
      state: "completed", finished_at: "2026-09-25T13:00:00.000Z",
      reply: { content_role: "room_interpreter_reply", text: "Bounded reply",
        result_sha256: crypto.createHash("sha256").update("Bounded reply").digest("hex") },
      failure_code: null, mission_authority: false, program_action: false };
    const body = { schema: "helix.shared_live_room.interpreter_evaluation_list.v1",
      api_version: "v1", ok: true, operation: "room.interpreter.evaluation_list",
      room: { room_id: interpreterRoomId }, turns: [turn], model_input: false,
      provider_calls: 0, task_handoff: false, reentry_required: true,
      answer_authority: false, assistant_answer: false, terminal_eligible: false,
      raw_content_included: true };
    h.request.mockResolvedValueOnce(response(body));
    expect((await h.connection.listHostedInterpreterEvaluationTurns(account, interpreterRoomId)).turns)
      .toEqual([turn]);
    h.request.mockResolvedValueOnce(response({ ...body, turns: [{ ...turn,
      reply: { ...turn.reply, provider_session_id: "must_remain_private" } }] }));
    await expect(h.connection.listHostedInterpreterEvaluationTurns(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "room_response_invalid" });
  });
  it("selects a hosted key only for the current OAuth room, node and interpreter preparation", async () => {
    const h = harness(); await h.connection.connect(account, token);
    let publicKey = "";
    const attachmentRef = "room_owner_attachment:11111111-1111-4111-8111-111111111111";
    const attachment = () => ({ attachment_ref: attachmentRef, revision: 1,
      node_ref: ownerNodeRef(publicKey), status: "reserved",
      expires_at: "2026-09-25T13:15:00Z", local_task_verified: false, dispatch_authority: false });
    const preparation = "room_interpreter:11111111-1111-4111-8111-111111111111";
    const session = { schema: "helix.shared_room_interpreter_preparation.v1",
      interpreter_session_id: preparation, room_id: interpreterRoomId, generation: 1,
      state: "configuration_pending", provider: "openai_agents_api",
      credential_source: "unconfigured", expected_payer: "host_openai_project_if_configured",
      usage_ceiling_turns: 0, shared_ai_active: false, model_input: false,
      provider_calls: 0, task_handoff: false, created_at: "2026-09-25T12:59:00Z",
      configured_at: null, removed_at: null };
    h.request.mockResolvedValueOnce(response({ ...receipt("status"),
      schema: "helix.shared_live_room.interpreter_status.v1", api_version: "v1",
      operation: "room.interpreter.status",
      room: { room_id: interpreterRoomId }, session }));
    h.request.mockImplementationOnce(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.operation).toBe("discover");
      publicKey = body.node_public_key;
      return response({ ...receipt("owner_node"), schema: "helix.shared_live_room.owner_node_discovery.v1",
        operation: "room.owner_node.discover", room: { room_id: interpreterRoomId }, attachment: null });
    });
    h.request.mockImplementationOnce(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.operation).toBe("reserve");
      expect(body.expected_revision).toBeNull();
      expect(body.node_public_key).toBe(publicKey);
      return response({ ...receipt("owner_node"), room: { room_id: interpreterRoomId },
        operation: "room.owner_node.reserve", attachment: attachment() });
    });
    const challengeId = "room_key_challenge:22222222-2222-4222-8222-222222222222";
    h.request.mockImplementationOnce(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ room_id: interpreterRoomId,
        preparation_session_id: preparation, preparation_generation: 1 });
      return response({ ...receipt("key_challenge"),
        schema: "helix.hosted_room_interpreter_key_challenge.v1",
        operation: "room.interpreter.key_challenge", room: { room_id: interpreterRoomId },
        room_id: interpreterRoomId, preparation_session_id: preparation,
        preparation_generation: 1, challenge_id: challengeId,
        attachment_ref: attachmentRef, attachment_revision: 1,
        node_ref: ownerNodeRef(publicKey), expires_at: "2026-09-25T13:02:00Z",
        model_input: false, provider_calls: 0 });
    });
    h.request.mockImplementationOnce(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ challenge_id: challengeId, room_id: interpreterRoomId,
        node_ref: ownerNodeRef(publicKey) });
      const key = crypto.createPublicKey({ key: Buffer.from(publicKey, "base64url"), format: "der", type: "spki" });
      expect(crypto.verify(null, hostedInterpreterKeyProofBytes("https://rooms.test", body), key,
        Buffer.from(body.signature, "base64url"))).toBe(true);
      expect(JSON.stringify(body)).not.toMatch(/profile-a|session-a|synthetic-room-access-token|api_key/i);
      return response({ ...receipt("key_select"),
        schema: "helix.hosted_room_interpreter_key_selection.v1",
        operation: "room.interpreter.key_select", room: { room_id: interpreterRoomId },
        room_id: interpreterRoomId, session: { ...session,
          interpreter_session_id: "room_interpreter:33333333-3333-4333-8333-333333333333",
          generation: 2, state: "configured", credential_source: "host_native_profile",
          expected_payer: "host_openai_project", usage_ceiling_turns: 1,
          configured_at: "2026-09-25T13:00:00Z" }, model_input: false,
        provider_calls: 0, shared_ai_active: false });
    });
    const selected = await h.connection.selectHostedInterpreterKey(account, interpreterRoomId, preparation, 1);
    expect(selected.session).toMatchObject({ state: "configured", shared_ai_active: false,
      provider_calls: 0 });
    expect(h.request).toHaveBeenCalledTimes(6);
  });
  it("keeps the human room OAuth connection after an optional AI-policy denial", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockImplementationOnce(async () => response({ error: "account_policy_blocked" }, 403));
    await expect(h.connection.readInterpreterStatus(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "account_policy_blocked", outcomeUnknown: false });
    expect(h.connection.status(account).ready).toBe(true);
    h.request.mockImplementationOnce(async () => response(receipt()));
    expect(await h.connection.list(account)).toMatchObject({ operation: "room.list" });
  });
  it("keeps the room grant after an optional read lacks scope", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: "insufficient_scope" }, 403));
    await expect(h.connection.readHostedCompanionEnvironmentBinding(account,
      interpreterRoomId, "room_source_binding:one", {
        sourceId: "source:one", worldId: "minecraft:one" }))
      .rejects.toMatchObject({ code: "insufficient_scope", outcomeUnknown: false });
    expect(h.connection.status(account).ready).toBe(true);
    expect(await h.connection.list(account)).toMatchObject({ operation: "room.list" });
  });
  it.each(["inventory", "requests", "current"])("keeps room chat after a source-only denial: %s", async kind => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: "source_binding_forbidden" }, 403));
    const denied = kind === "inventory"
      ? h.connection.listHostedSources(account, interpreterRoomId)
      : kind === "requests"
        ? h.connection.listHostedMinecraftPlayerReleaseRequests(account, interpreterRoomId, "room_source_binding:one")
        : h.connection.readHostedMinecraftPlayerReleaseCurrent(account, interpreterRoomId,
          "room_source_binding:one", "observed_actor:0123456789abcdef01234567", "paired_codex");
    await expect(denied).rejects.toMatchObject({ code: "source_binding_forbidden", outcomeUnknown: false });
    expect(h.connection.status(account).ready).toBe(true);
    expect(await h.connection.list(account)).toMatchObject({ operation: "room.list" });
  });
  it("reads and posts exact human room text without turning it into model input", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const message = { message_id: "room_message:22222222-2222-4222-8222-222222222222",
      room_id: interpreterRoomId, author_participant_id: "participant:guest", text: "Hello room",
      created_at: "2026-09-25T13:00:00.000Z", content_role: "room_member_text",
      answer_authority: false, assistant_answer: false, terminal_eligible: false };
    const common = { api_version: "v1", ok: true, room: { room_id: interpreterRoomId },
      model_input: false, task_handoff: false, reentry_required: true,
      answer_authority: false, assistant_answer: false, terminal_eligible: false,
      raw_content_included: true };
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/text-messages`);
      expect(init?.method).toBe("GET");
      return response({ ...common, schema: "helix.shared_live_room.text_list.v1",
        operation: "room.text.list", messages: [message] });
    });
    expect((await h.connection.listTextMessages(account, interpreterRoomId)).messages).toEqual([message]);
    const clientMessageId = "room-text:33333333-3333-4333-8333-333333333333";
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe(`https://rooms.test/api/v1/rooms/${encodeURIComponent(interpreterRoomId)}/text-messages`);
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${token}`, "Idempotency-Key": clientMessageId });
      expect(JSON.parse(String(init?.body))).toEqual({ client_message_id: clientMessageId, text: "Hello room" });
      return response({ ...common, schema: "helix.shared_live_room.text_send.v1",
        operation: "room.text.send", message });
    });
    expect((await h.connection.sendTextMessage(account, interpreterRoomId,
      { client_message_id: clientMessageId, text: "Hello room" })).message).toEqual(message);
  });
  it("keeps the room grant after a text membership denial without admitting text", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: "room_forbidden" }, 403));
    await expect(h.connection.listTextMessages(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "room_forbidden" });
    expect(h.connection.status(account).ready).toBe(true);
    expect(await h.connection.list(account)).toMatchObject({ operation: "room.list" });
  });
  it("keeps the room grant after a companion source read is denied for that room", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: "room_forbidden" }, 403));
    await expect(h.connection.listHostedSources(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "room_forbidden", outcomeUnknown: false });
    expect(h.connection.status(account).ready).toBe(true);
    h.request.mockResolvedValueOnce(response({ error: "room_forbidden" }, 403));
    await expect(h.connection.readHostedSourceCredentialStatus(account,
      interpreterRoomId, "room_source_binding:one"))
      .rejects.toMatchObject({ code: "room_forbidden", outcomeUnknown: false });
    expect(h.connection.status(account).ready).toBe(true);
    h.request.mockResolvedValueOnce(response({ error: "room_forbidden" }, 403));
    await expect(h.connection.readHostedCompanionSourceCurrent(account,
      interpreterRoomId, "room_source_binding:one", {
        sourceId: "source:one", worldId: "minecraft:one" }))
      .rejects.toMatchObject({ code: "room_forbidden", outcomeUnknown: false });
    expect(h.connection.status(account).ready).toBe(true);
    expect(await h.connection.list(account)).toMatchObject({ operation: "room.list" });
  });
  it("keeps the room grant after a text feature-policy denial without admitting text", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: "account_policy_blocked" }, 403));
    await expect(h.connection.listTextMessages(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "account_policy_blocked", outcomeUnknown: false });
    expect(h.connection.status(account).ready).toBe(true);
    expect(await h.connection.list(account)).toMatchObject({ operation: "room.list" });
  });
  it("keeps the room grant when optional text-release reads are policy-denied", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: "account_policy_blocked" }, 403));
    await expect(h.connection.listOwnTextReleases(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "account_policy_blocked", outcomeUnknown: false });
    expect(h.connection.status(account).ready).toBe(true);
    expect(await h.connection.list(account)).toMatchObject({ operation: "room.list" });
  });
  it("keeps the room grant when a room-specific read is forbidden", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: "room_forbidden" }, 403));
    await expect(h.connection.listOwnTextReleases(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "room_forbidden", outcomeUnknown: false });
    expect(h.connection.status(account).ready).toBe(true);
    expect(await h.connection.list(account)).toMatchObject({ operation: "room.list" });
  });
  it("keeps room text available when optional voice renewal inspection requires a present owner", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: "discord_voice_renewal_room_unavailable" }, 403));
    await expect(h.connection.inspectDiscordVoiceRenewal(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "discord_voice_renewal_room_unavailable", outcomeUnknown: false });
    expect(h.connection.status(account).ready).toBe(true);
    h.request.mockResolvedValueOnce(response({ api_version: "v1", ok: true,
      schema: "helix.shared_live_room.text_list.v1", operation: "room.text.list",
      room: { room_id: interpreterRoomId }, messages: [], model_input: false,
      task_handoff: false, reentry_required: true, answer_authority: false,
      assistant_answer: false, terminal_eligible: false, raw_content_included: true }));
    expect((await h.connection.listTextMessages(account, interpreterRoomId)).messages).toEqual([]);
  });
  it.each([
    { status: 401, code: "room_forbidden" },
    { status: 403, code: "account_not_linked" },
  ])("clears the room grant on a text read authentication failure $status $code", async ({ status, code }) => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: code }, status));
    await expect(h.connection.listTextMessages(account, interpreterRoomId))
      .rejects.toMatchObject({ code });
    expect(h.connection.status(account).ready).toBe(false);
  });
  const capture = { handoff_id: "handoff:one", realtime_session_id: "realtime:one", runtime_id: "runtime:one",
    speaker_participant_id: "participant:guest", captured_at_ms: Date.parse("2026-09-25T12:59:00Z"),
    consent_version: 1, consent_receipt_ref: "consent:one", transcript_text_hash: `sha256:${"a".repeat(64)}`,
    transcript_text_char_count: 25 };
  const connectedNode = async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockImplementationOnce(async (_url, init) => reservedResponse(JSON.parse(String(init?.body))));
    const reserved = await h.connection.reserveOwnerNode(account, roomId, null, "node-reserve-test");
    return { ...h, attachment: nativeHostedRoomAttachmentSchema.parse(reserved.attachment) };
  };
  const handoffResponse = (attachment: unknown, handoffs: unknown[] = [capture], operation = "handoff_list") => response({
    ...receipt("owner_node"), schema: "helix.shared_live_room.owner_node_handoffs.v1",
    operation: `room.owner_node.${operation}`, attachment, handoffs, dispatch_authority: false,
  });
  it.each(["valid", "text", "speaker", "attachment", "expired", "long-expiry", "extra", "answer"])("validates exact reviewed instruction response: %s", async kind => {
    const h = await connectedNode(), text = "Preserve this  exact instruction.\n".repeat(20);
    const evidence = { ...capture, transcript_text_char_count: text.length,
      transcript_text_hash: `sha256:${crypto.createHash("sha256").update(text).digest("hex")}` };
    const payload = { ...receipt("owner_node"), schema: "helix.shared_live_room.instruction_observation.v1",
      api_version: "v1", operation: "room.instruction.read", attachment: { ...h.attachment }, capture: { ...evidence },
      transfer_ref: crypto.randomUUID(), expires_at: "2026-09-25T13:02:00Z", instruction_text: text,
      raw_content_included: true, dispatch_authority: false };
    if (kind === "text") payload.instruction_text += "edited";
    if (kind === "speaker") payload.capture.speaker_participant_id = "participant:other";
    if (kind === "attachment") payload.attachment.revision++;
    if (kind === "expired") payload.expires_at = "2026-09-25T12:59:59Z";
    if (kind === "long-expiry") payload.expires_at = "2026-09-25T13:11:00Z";
    if (kind === "extra") Object.assign(payload, { foreign_text: "extra" });
    if (kind === "answer") payload.answer_authority = true;
    h.request.mockImplementationOnce(async (url, init) => {
      expect(url).toBe("https://rooms.test/api/v1/rooms/owner-instruction");
      const proof = JSON.parse(String(init?.body));
      expect(verifyOwnerNodeRequest("https://rooms.test", proof, Date.parse("2026-09-25T13:00:00Z"))).toBe(true);
      expect(proof).toMatchObject({ operation: "handoff_validate", handoff_id: evidence.handoff_id, transcript_text_hash: evidence.transcript_text_hash });
      return response(payload);
    });
    if (kind === "valid") expect((await h.connection.readReviewedOwnerInstruction(account, roomId, h.attachment, evidence)).instruction_text).toBe(text);
    else await expect(h.connection.readReviewedOwnerInstruction(account, roomId, h.attachment, evidence)).rejects.toMatchObject({ code: "room_response_invalid" });
  });
  const claimDigest = "c".repeat(64);
  const claimPayload = (attachment: ReturnType<typeof nativeHostedRoomAttachmentSchema.parse>, operation = "handoff_claim") => ({
    ...receipt("owner_node"), schema: "helix.shared_live_room.owner_node_handoffs.v1", operation: `room.owner_node.${operation}`,
    attachment, handoffs: [{ ...capture }], dispatch_authority: false,
    claim: { claim_ref: "room_handoff_claim:11111111-1111-4111-8111-111111111111", handoff_id: capture.handoff_id,
      attachment_ref: attachment.attachment_ref, attachment_revision: attachment.revision, node_ref: attachment.node_ref,
      transcript_text_hash: capture.transcript_text_hash, dispatch_digest: claimDigest, status: "claimed", dispatch_authority: false },
  });

  it("signs capture claim and fresh claim validation without sending the private task or speaker tuple", async () => {
    const h = await connectedNode();
    for (const operation of ["handoff_claim", "handoff_claim_validate"] as const) {
      h.request.mockImplementationOnce(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({ operation, handoff_id: capture.handoff_id, transcript_text_hash: capture.transcript_text_hash, dispatch_digest: claimDigest });
        expect(verifyOwnerNodeRequest("https://rooms.test", body, Date.parse("2026-09-25T13:00:00Z"))).toBe(true);
        expect(JSON.stringify(body)).not.toMatch(/speaker_participant_id|binding_id|client_session_ref|private_key|transcript_text"/);
        return response(claimPayload(h.attachment, operation));
      });
      if (operation === "handoff_claim") expect(await h.connection.claimOwnerNodeHandoff(account, roomId, h.attachment, capture, claimDigest))
        .toMatchObject({ dispatch_digest: claimDigest, status: "claimed", dispatch_authority: false });
      else await expect(h.connection.validateOwnerNodeHandoffClaim(account, roomId, h.attachment, capture, claimDigest)).resolves.toBeUndefined();
    }
  });

  it.each(["capture", "speaker", "consent", "digest", "node", "attachment", "revision", "hash", "claim_extra", "missing_claim"])(
    "rejects a hosted claim response with mismatched %s", async kind => {
      const h = await connectedNode(), payload = claimPayload(h.attachment);
      if (kind === "capture") payload.claim.handoff_id = "handoff:changed";
      if (kind === "speaker") payload.handoffs[0].speaker_participant_id = "participant:changed";
      if (kind === "consent") payload.handoffs[0].consent_version += 1;
      if (kind === "digest") payload.claim.dispatch_digest = "d".repeat(64);
      if (kind === "node") payload.claim.node_ref = `room_node:sha256:${"d".repeat(64)}`;
      if (kind === "attachment") payload.claim.attachment_ref = "room_owner_attachment:22222222-2222-4222-8222-222222222222";
      if (kind === "revision") payload.claim.attachment_revision += 1;
      if (kind === "hash") payload.claim.transcript_text_hash = `sha256:${"d".repeat(64)}`;
      if (kind === "claim_extra") Object.assign(payload.claim, { unexpected: "extra" });
      if (kind === "missing_claim") delete (payload as { claim?: unknown }).claim;
      h.request.mockResolvedValueOnce(response(payload));
      await expect(h.connection.claimOwnerNodeHandoff(account, roomId, h.attachment, capture, claimDigest))
        .rejects.toMatchObject({ code: "room_handoff_claim_changed", outcomeUnknown: true });
    },
  );

  it("does not retry an uncertain claim and cannot recover another connection's node key", async () => {
    const h = await connectedNode(), before = h.request.mock.calls.length;
    h.request.mockRejectedValueOnce(new Error("fixture network response lost"));
    await expect(h.connection.claimOwnerNodeHandoff(account, roomId, h.attachment, capture, claimDigest))
      .rejects.toMatchObject({ code: "room_transport_failed", outcomeUnknown: true });
    expect(h.request).toHaveBeenCalledTimes(before + 1);
    h.connection.disconnect(); await h.connection.connect(account, token);
    const after = h.request.mock.calls.length;
    await expect(h.connection.claimOwnerNodeHandoff(account, roomId, h.attachment, capture, claimDigest))
      .rejects.toMatchObject({ code: "room_owner_node_required" });
    expect(h.request).toHaveBeenCalledTimes(after);
  });
  it("reads metadata and independently validates the exact captured speaker evidence on the private connection", async () => {
    const h = await connectedNode(); h.request.mockResolvedValueOnce(handoffResponse(h.attachment));
    expect(await h.connection.listOwnerNodeHandoffs(account, roomId, h.attachment)).toEqual([capture]);
    h.request.mockImplementationOnce(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ operation: "handoff_validate", handoff_id: capture.handoff_id, transcript_text_hash: capture.transcript_text_hash });
      expect(body).not.toHaveProperty("speaker_participant_id");
      expect(verifyOwnerNodeRequest("https://rooms.test", body, Date.parse("2026-09-25T13:00:00Z"))).toBe(true);
      return handoffResponse(h.attachment, [capture], "handoff_validate");
    });
    await expect(h.connection.validateOwnerNodeHandoff(account, roomId, h.attachment, capture)).resolves.toBeUndefined();
  });
  it.each(["speaker", "consent", "runtime", "hash"])("rejects validation response with changed %s", async field => {
    const h = await connectedNode(); const changed = { ...capture };
    if (field === "speaker") changed.speaker_participant_id = "participant:other";
    if (field === "consent") changed.consent_version += 1;
    if (field === "runtime") changed.runtime_id = "runtime:other";
    if (field === "hash") changed.transcript_text_hash = `sha256:${"b".repeat(64)}`;
    h.request.mockResolvedValueOnce(handoffResponse(h.attachment, [changed], "handoff_validate"));
    await expect(h.connection.validateOwnerNodeHandoff(account, roomId, h.attachment, capture)).rejects.toMatchObject({ code: "room_handoff_changed" });
  });
  it("does not read a previous node's captures after reconnect", async () => {
    const h = await connectedNode(); h.connection.disconnect(); await h.connection.connect(account, token);
    const calls = h.request.mock.calls.length;
    await expect(h.connection.listOwnerNodeHandoffs(account, roomId, h.attachment)).rejects.toMatchObject({ code: "room_owner_node_required" });
    expect(h.request).toHaveBeenCalledTimes(calls);
  });
  it("signs read-only discovery with a new node key and accepts an expired opaque reservation", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockImplementationOnce(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.operation).toBe("discover"); expect(body.expected_revision).toBeNull();
      expect(verifyOwnerNodeRequest("https://rooms.test", body, Date.parse("2026-09-25T13:00:00Z"))).toBe(true);
      return response({ ...receipt("owner_node"), schema: "helix.shared_live_room.owner_node_discovery.v1",
        operation: "room.owner_node.discover", attachment: {
          attachment_ref: "room_owner_attachment:11111111-1111-4111-8111-111111111111", revision: 3,
          node_ref: `room_node:sha256:${"a".repeat(64)}`, status: "revoked", expires_at: "2026-09-25T12:00:00Z",
          local_task_verified: false, dispatch_authority: false } });
    });
    expect((await h.connection.discoverOwnerNode(account, roomId)).attachment).toMatchObject({ revision: 3, status: "revoked" });
    expect(h.request).toHaveBeenCalledTimes(2);
  });
  it("rejects malformed discovery instead of inferring that no attachment exists", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ ...receipt("owner_node"), schema: "helix.shared_live_room.owner_node_discovery.v1",
      operation: "room.owner_node.discover", attachment: { revision: 1 } }));
    await expect(h.connection.discoverOwnerNode(account, roomId)).rejects.toMatchObject({ code: "room_response_invalid" });
  });
  const reservedResponse = (body: { node_public_key: string }, patch = {}) => response({
    ...receipt("owner_node"), operation: "room.owner_node.reserve",
    attachment: { attachment_ref: "room_owner_attachment:11111111-1111-4111-8111-111111111111",
      node_ref: ownerNodeRef(body.node_public_key), revision: 1, status: "reserved",
      expires_at: "2026-09-25T13:15:00Z", local_task_verified: false, dispatch_authority: false, ...patch },
  });

  it("keeps node signing private and rotates the node-session identity on reconnect", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const publicKeys: string[] = [];
    const reserve = async () => {
      h.request.mockImplementationOnce(async (url, init) => {
        expect(url).toBe("https://rooms.test/api/v1/rooms/owner-node");
        const body = JSON.parse(String(init?.body));
        publicKeys.push(body.node_public_key);
        expect(verifyOwnerNodeRequest("https://rooms.test", body, Date.parse("2026-09-25T13:00:00Z"))).toBe(true);
        expect(JSON.stringify(body)).not.toMatch(/private_key|profile-a|session-a|reasoning_binding|chat_session/);
        return reservedResponse(body);
      });
      return h.connection.reserveOwnerNode(account, roomId, null, "owner-node-test-001");
    };
    await reserve();
    h.connection.disconnect(); await h.connection.connect(account, token);
    await reserve();
    expect(publicKeys[0]).not.toBe(publicKeys[1]);
  });

  it.each([{ node_ref: "room_node:other" }, { revision: 2 }, { dispatch_authority: true }, { local_task_verified: true }])(
    "withholds an unbound or authority-escalating attachment response %#", async patch => {
      const h = harness(); await h.connection.connect(account, token);
      h.request.mockImplementationOnce(async (_url, init) => reservedResponse(JSON.parse(String(init?.body)), patch));
      await expect(h.connection.reserveOwnerNode(account, roomId, null, "owner-node-test-001"))
        .rejects.toMatchObject({ code: "room_response_invalid", outcomeUnknown: true });
    });

  it("withholds reservation success after disconnect while preserving outcome uncertainty", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockImplementationOnce(async (_url, init) => {
      h.connection.disconnect(); return reservedResponse(JSON.parse(String(init?.body)));
    });
    await expect(h.connection.reserveOwnerNode(account, roomId, null, "owner-node-test-001"))
      .rejects.toMatchObject({ code: "room_connection_changed", outcomeUnknown: true });
  });

  it("scopes disconnect to the initiating account and cancels its in-flight connection", async () => {
    const h = harness(); await h.connection.connect(account, token);
    expect(h.connection.disconnectFor({ ...account, sessionId: "other" })).toBe(false);
    expect(h.connection.status(account).ready).toBe(true);
    let release!: (value: Response) => void;
    h.request.mockImplementationOnce(async () => new Promise(resolve => { release = resolve; }));
    const connecting = h.connection.connect(account, token);
    const rejected = expect(connecting).rejects.toMatchObject({ code: "room_connection_changed" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect(h.connection.disconnectFor(account)).toBe(true);
    release(response(receipt())); await rejected;
    expect(h.connection.status(account).ready).toBe(false);
  });
  it("keeps a valid room grant until a same-account replacement is admitted", async () => {
    const h = harness(); await h.connection.connect(account, token);
    expect(h.connection.status(account).room_source_scope_ready).toBe(false);
    h.verify.mockResolvedValueOnce({ ...(await h.verify()), scopes: new Set(["openid"]) });
    await expect(h.connection.connect(account, "replacement-token-123456"))
      .rejects.toMatchObject({ code: "room_authorization_insufficient" });
    expect(h.connection.status(account).ready).toBe(true);
    let release!: (value: Response) => void;
    h.request.mockImplementationOnce(async () => new Promise(resolve => { release = resolve; }));
    const renewal = h.connection.connect(account, "replacement-token-123456");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect(h.connection.status(account).ready).toBe(true);
    release(response(receipt()));
    await expect(renewal).resolves.toMatchObject({ ready: true });
    expect(h.connection.status(account).ready).toBe(true);
  });
  it("reports source scope only for a verified current grant", async () => {
    const h = harness();
    expect(h.connection.status(account).room_source_scope_ready).toBe(false);
    h.verify.mockResolvedValueOnce({ ...(await h.verify()), scopes: new Set([
      HELIX_SHARED_LIVE_ROOM_READ_SCOPE, HELIX_SHARED_LIVE_ROOM_MANAGE_SCOPE,
      HELIX_SHARED_LIVE_ROOM_SOURCE_MANAGE_SCOPE,
    ]) });
    await h.connection.connect(account, token);
    expect(h.connection.status(account).room_source_scope_ready).toBe(true);
    h.advance();
    expect(h.connection.status(account).room_source_scope_ready).toBe(false);
  });
  it("proves the remote account before readiness and sends joins only to the fixed authority", async () => {
    const h = harness();
    const status = await h.connection.connect(account, token);
    expect(status.ready).toBe(true);
    expect(JSON.stringify(status)).not.toContain(token);
    expect(h.request.mock.calls[0][0]).toBe("https://rooms.test/api/v1/rooms");
    h.request.mockResolvedValueOnce(response(receipt("join"), 201));
    await h.connection.join(account, { room_id: roomId, invite_code: invite }, "native-join-001");
    const [url, init] = h.request.mock.calls[1];
    expect(url).toBe("https://rooms.test/api/v1/rooms/join");
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": "native-join-001" } });
    expect(JSON.stringify(init?.headers)).not.toMatch(/cookie|x-casimir-desktop/i);
  });

  it.each(["http://rooms.test", "https://evil.test", "https://rooms.test/path", "https://rooms.test/?token=x"])("rejects an unbound authority %s", origin => {
    const h = harness();
    expect(() => new NativeSharedLiveRoomConnection({ origin, verifier: h.verifier })).toThrow();
  });

  it("requires verified room scopes before any remote request", async () => {
    const h = harness();
    h.verify.mockResolvedValueOnce({ ...(await h.verify()), scopes: new Set(["openid"]) });
    await expect(h.connection.connect(account, token)).rejects.toMatchObject({ code: "room_authorization_insufficient" });
    expect(h.request).not.toHaveBeenCalled();
  });

  it("does not mistake a local account link for a remote one", async () => {
    const h = harness();
    h.request.mockResolvedValueOnce(response({ error: "account_not_linked" }, 403));
    await expect(h.connection.connect(account, token)).rejects.toMatchObject({ code: "account_not_linked" });
    expect(h.connection.status(account).ready).toBe(false);
  });

  it.each([
    ["discord_stream_room_access_off", 403],
    ["discord_stream_owner_absent", 409],
    ["discord_stream_channel_not_bound", 409],
  ])("preserves a valid room grant after stream policy denial %s", async (reason, status) => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: "room_forbidden", message: reason }, status));
    await expect(h.connection.inspectDiscordStream(account, interpreterRoomId))
      .rejects.toMatchObject({ code: reason });
    expect(h.connection.status(account).ready).toBe(true);
  });

  it("does not trust arbitrary stream denial text", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: "room_forbidden", message: "untrusted detail" }, 403));
    await expect(h.connection.inspectDiscordStream(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "room_forbidden" });
    expect(h.connection.status(account).ready).toBe(false);
  });

  it("clears the room grant on a stream authentication failure despite a policy-shaped body", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response({ error: "room_forbidden",
      message: "discord_stream_channel_not_bound" }, 401));
    await expect(h.connection.inspectDiscordStream(account, interpreterRoomId))
      .rejects.toMatchObject({ code: "room_forbidden" });
    expect(h.connection.status(account).ready).toBe(false);
  });

  it("denies another local session without removing the owner's connection", async () => {
    const h = harness(); await h.connection.connect(account, token);
    await expect(h.connection.list({ ...account, sessionId: "other-session" })).rejects.toMatchObject({ code: "room_connection_required" });
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.connection.status(account).ready).toBe(true);
  });

  it("clears expired grants and remote authorization failures", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(new Response("not JSON", { status: 401 }));
    await expect(h.connection.list(account)).rejects.toThrow();
    expect(h.connection.status(account).ready).toBe(false);
    await h.connection.connect(account, token); h.advance();
    await expect(h.connection.list(account)).rejects.toMatchObject({ code: "room_connection_required" });
    expect(h.request).toHaveBeenCalledTimes(3);
  });

  it("does not restore a grant after disconnect during remote validation", async () => {
    const h = harness(); let resolve!: (r: Response) => void;
    h.request.mockImplementationOnce(async () => new Promise<Response>(r => { resolve = r; }));
    const connecting = h.connection.connect(account, token);
    await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
    h.connection.disconnect(); resolve(response(receipt()));
    await expect(connecting).rejects.toMatchObject({ code: "room_connection_changed" });
    expect(h.connection.status(account).ready).toBe(false);
  });

  it("does not retry a join after a network failure or return raw transport errors", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockRejectedValueOnce(new Error(`upstream ${token} ${invite}`));
    await expect(h.connection.join(account, { room_id: roomId, invite_code: invite }, "native-join-001"))
      .rejects.toMatchObject({ code: "room_transport_failed", outcomeUnknown: true, message: "room_transport_failed" });
    expect(h.request).toHaveBeenCalledTimes(2);
  });

  it("rejects a response for another room and flags the uncertain mutation outcome", async () => {
    const h = harness(); await h.connection.connect(account, token);
    h.request.mockResolvedValueOnce(response(receipt("join", { room: { room_id: "shared_realtime_room:wrong" } }), 201));
    await expect(h.connection.join(account, { room_id: roomId, invite_code: invite }, "native-join-001"))
      .rejects.toMatchObject({ code: "room_response_invalid", outcomeUnknown: true });
  });

  it.each([{ answer_authority: true }, { raw_content_included: true }, { note: token }, { note: invite },
    { rooms: [{ answer_authority: true }] }])("rejects unsafe receipts %#", async fields => {
    const h = harness(); h.request.mockResolvedValueOnce(response(receipt("list", fields)));
    await expect(h.connection.connect(account, token)).rejects.toMatchObject({ code: "room_response_invalid" });
    expect(h.connection.status(account).ready).toBe(false);
  });

  it("bounds upstream receipt bytes", async () => {
    const h = harness(); h.request.mockResolvedValueOnce(new Response("x".repeat(1024 * 1024 + 1)));
    await expect(h.connection.connect(account, token)).rejects.toMatchObject({ code: "room_transport_failed" });
  });

  it.each(["disconnect", "expiry"])("suppresses late join disclosure after %s without claiming the join was undone", async reason => {
    const h = harness(); await h.connection.connect(account, token);
    let resolve!: (r: Response) => void;
    h.request.mockImplementationOnce(async () => new Promise<Response>(r => { resolve = r; }));
    const joining = h.connection.join(account, { room_id: roomId, invite_code: invite }, "late-join-001");
    await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
    if (reason === "disconnect") h.connection.disconnect(); else h.advance();
    resolve(response(receipt("join"), 201));
    await expect(joining).rejects.toMatchObject({ code: "room_connection_changed", outcomeUnknown: true });
    expect(h.connection.status(account).ready).toBe(false);
  });

  it("requires a new connection object after verifier audience configuration changes", async () => {
    const h = harness();
    h.verifier.audience = () => "https://another.test/mcp";
    await expect(h.connection.connect(account, token)).rejects.toMatchObject({ code: "room_authorization_insufficient" });
    expect(h.request).not.toHaveBeenCalled();
  });

  it("requests and reads only one exact companion scene probe", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const bindingId = "room_source_binding:one";
    const actorEntityId = "123e4567-e89b-42d3-a456-426614174000";
    const target = { x: 4, y: 64, z: 0 };
    const base = { schema: "casimir.hosted_companion_scene_probe.v1",
      ok: true, room_id: interpreterRoomId, binding_id: bindingId,
      credential_included: false, raw_content_included: false,
      reentry_required: true, answer_authority: false,
      assistant_answer: false, terminal_eligible: false };
    h.request.mockImplementationOnce(async (_url, init) => {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({
        actor_entity_id: actorEntityId, target });
      return response({ ...base,
        operation: "room.source.companion_scene_probe.request",
        probe_request_id: "probe:one", available: false,
        expires_at: "2026-09-25T13:00:10.000Z" });
    });
    const pending = await h.connection.requestHostedCompanionSceneProbe(
      account, interpreterRoomId, bindingId, actorEntityId, target,
      "probe:stable:one");
    expect(pending.probe_request_id).toBe("probe:one");
    const scene = { world_id: "minecraft:one",
      source_binding_id: bindingId, actor_entity_id: actorEntityId,
      target, target_block: "minecraft:cobblestone",
      companion_position: { x: 3.5, y: 64, z: 0.5 },
      observed_at: "2026-09-25T13:00:00.000Z",
      evidence_revision: 101, game_tick: 101,
      evidence_ref: "probe-result:one" };
    h.request.mockResolvedValueOnce(response({ ...base,
      operation: "room.source.companion_scene_probe.read",
      request_id: "probe:one", available: true, scene }));
    await expect(h.connection.readHostedCompanionSceneProbe(account,
      interpreterRoomId, bindingId, "probe:one", {
        worldId: "minecraft:one", actorEntityId, target }))
      .resolves.toEqual(scene);
    h.request.mockResolvedValueOnce(response({ ...base,
      operation: "room.source.companion_scene_probe.read",
      request_id: "probe:one", available: true, scene }));
    await expect(h.connection.readHostedCompanionSceneProbe(account,
      interpreterRoomId, bindingId, "probe:one", {
        worldId: "minecraft:other", actorEntityId, target }))
      .rejects.toMatchObject({ code: "companion_scene_probe_invalid" });
  });

  it("checks the exact owner-scoped companion region response", async () => {
    const h = harness(); await h.connection.connect(account, token);
    const bindingId = "room_source_binding:one";
    const actorEntityId = "123e4567-e89b-42d3-a456-426614174000";
    const center = { x: 4, y: 64, z: 0 };
    const base = { schema: "casimir.hosted_companion_region_probe.v1",
      ok: true, room_id: interpreterRoomId, binding_id: bindingId,
      credential_included: false, raw_content_included: false,
      reentry_required: true, answer_authority: false,
      assistant_answer: false, terminal_eligible: false };
    h.request.mockImplementationOnce(async (_url, init) => {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({
        actor_entity_id: actorEntityId, target: center });
      return response({ ...base,
        operation: "room.source.companion_region_probe.request",
        probe_request_id: "probe:region:one", available: false,
        expires_at: "2026-09-25T13:00:10.000Z" });
    });
    const pending = await h.connection.requestHostedCompanionRegionProbe(
      account, interpreterRoomId, bindingId, actorEntityId, center,
      "probe:region:stable:one");
    expect(pending.probe_request_id).toBe("probe:region:one");
    const region = { world_id: "minecraft:one",
      source_binding_id: bindingId, actor_entity_id: actorEntityId,
      producer_epoch_ref: "adapter_epoch:one",
      source_admission_ref: "admission:one",
      dimension_id: "minecraft:overworld", center,
      placement_volume_clear: true,
      companion_position: { x: 4.5, y: 64, z: 0.5 },
      palette: [{ block: "minecraft:air", count: 245 }],
      columns: Array.from({ length: 49 }, (_, index) => ({
        offset: [Math.floor(index / 7) - 3, index % 7 - 3],
        runs: [{ y: [-2, 2], p: 0, f: 1 }],
      })), observed_at: "2026-09-25T13:00:00.000Z",
      evidence_revision: 101, game_tick: 101,
      evidence_ref: "probe-result:region:one" };
    h.request.mockResolvedValueOnce(response({ ...base,
      operation: "room.source.companion_region_probe.read",
      request_id: "probe:region:one", available: true, region }));
    await expect(h.connection.readHostedCompanionRegionProbe(account,
      interpreterRoomId, bindingId, "probe:region:one", {
        worldId: "minecraft:one", actorEntityId, center }))
      .resolves.toEqual(region);
    h.request.mockResolvedValueOnce(response({ ...base,
      operation: "room.source.companion_region_probe.read",
      request_id: "probe:region:one", available: true, region }));
    await expect(h.connection.readHostedCompanionRegionProbe(account,
      interpreterRoomId, bindingId, "probe:region:one", {
        worldId: "minecraft:one", actorEntityId,
        center: { ...center, x: 5 } }))
      .rejects.toMatchObject({ code: "companion_region_probe_invalid" });
    h.request.mockResolvedValueOnce(response({
      ...base, schema: "casimir.hosted_companion_source_current.v1",
      operation: "room.source.companion_source_current.read",
      source_id: "source:one", world_id: "minecraft:one",
      producer_epoch_ref: "adapter_epoch:one",
      source_admission_ref: "admission:one",
      observed_at: "2026-09-25T13:00:00.000Z",
    }));
    await expect(h.connection.readHostedCompanionSourceCurrent(account,
      interpreterRoomId, bindingId, { sourceId: "source:one",
        worldId: "minecraft:one" })).resolves.toMatchObject({
      source_admission_ref: "admission:one",
      producer_epoch_ref: "adapter_epoch:one" });
    const hostedEnvironment = { ...base,
      schema: "casimir.hosted_companion_environment_binding.v1",
      operation: "room.source.companion_environment_binding.read",
      source_id: "source:one", world_id: "minecraft:one",
      environment_binding_id: "environment_binding:hosted-exact" };
    h.request.mockResolvedValueOnce(response(hostedEnvironment));
    await expect(h.connection.readHostedCompanionEnvironmentBinding(account,
      interpreterRoomId, bindingId, { sourceId: "source:one",
        worldId: "minecraft:one" })).resolves.toMatchObject({
      environment_binding_id: "environment_binding:hosted-exact" });
    h.request.mockResolvedValueOnce(response(hostedEnvironment));
    await expect(h.connection.readHostedCompanionEnvironmentBinding(account,
      interpreterRoomId, bindingId, { sourceId: "source:one",
        worldId: "minecraft:other" })).rejects.toMatchObject({
      code: "companion_environment_binding_invalid" });
  });
});
