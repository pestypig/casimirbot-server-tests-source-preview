import { beforeEach, describe, expect, it, vi } from "vitest";
import { discordPersonalStreamId } from "@shared/discord-stream-selection";
import { helixSharedLiveRoomIdSchema } from
  "@shared/contracts/helix-shared-live-room-agent.v1";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  roomsAccess: vi.fn(),
  membership: vi.fn(),
}));
vi.mock("../../../db/client", () => ({
  ensureDatabase: vi.fn(async () => undefined),
  getPool: () => ({ query: mocks.query }),
}));
vi.mock("../../helix-account/account-session-store", () => ({
  hasActiveSharedRealtimeRoomsAccessForProfile: mocks.roomsAccess,
}));
vi.mock("../../helix-ask/realtime-room/room-store/rooms", () => ({
  readSharedRealtimeRoomMembership: mocks.membership,
}));

import { inspectDiscordStream, inspectDiscordStreamProposal, proposeDiscordStream,
  requireDiscordStreamOwner, requirePersonalDiscordStreamDestination } from
  "../discord-stream-selection";

const profileId = "owner-profile";
const roomId = "shared_realtime_room:ce03ad8e-d0cb-4d73-8324-94b069f8e8c8";
const guildId = "1326743635819237396";
const channelId = "1326743635819237399";
const personalSessionId = "discord_session:ce03ad8e-d0cb-4d73-8324-94b069f8e8c8";
const commanderId = "1326743635819237398";
const session = (sharedRoomId = roomId) => ({
  status: "active", linked_profile_id: profileId,
  shared_live_room_id: sharedRoomId, guild_id: guildId,
  text_channel_id: channelId,
});

beforeEach(() => {
  mocks.query.mockReset(); mocks.roomsAccess.mockReset(); mocks.membership.mockReset();
  mocks.roomsAccess.mockResolvedValue(true);
  mocks.membership.mockResolvedValue({ role: "owner", presence: "present", roomStatus: "open" });
});

describe("Discord stream destination binding", () => {
  it("queries the exact active room before limiting session rows", async () => {
    mocks.query.mockResolvedValue({ rows: [{ session_json: session() }] });
    await expect(requireDiscordStreamOwner(profileId, roomId))
      .resolves.toEqual({ guildId, channelId });
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining(
      "session_json->>'shared_live_room_id'=$2"), [profileId, roomId]);
    expect(mocks.query.mock.calls[0][0]).toContain("session_json->>'status'='active'");
  });

  it("rejects a returned session bound to another room", async () => {
    mocks.query.mockResolvedValue({ rows: [{ session_json: session("shared_realtime_room:other") }] });
    await expect(requireDiscordStreamOwner(profileId, roomId))
      .rejects.toMatchObject({ code: "discord_stream_channel_not_bound" });
  });

  it("requires account room access and present owner before reading sessions", async () => {
    mocks.roomsAccess.mockResolvedValueOnce(false);
    await expect(requireDiscordStreamOwner(profileId, roomId))
      .rejects.toMatchObject({ code: "discord_stream_room_access_off" });
    mocks.membership.mockResolvedValueOnce({ role: "owner", presence: "absent", roomStatus: "open" });
    await expect(requireDiscordStreamOwner(profileId, roomId))
      .rejects.toMatchObject({ code: "discord_stream_owner_absent" });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("rejects a bound session with an invalid Discord destination", async () => {
    mocks.query.mockResolvedValue({ rows: [{ session_json: {
      ...session(), text_channel_id: "invalid-channel",
    } }] });
    await expect(requireDiscordStreamOwner(profileId, roomId))
      .rejects.toMatchObject({ code: "discord_stream_channel_not_bound" });
  });
});

describe("personal Discord stream destination binding", () => {
  const personalSession = () => ({
    ...session(null), session_id: personalSessionId,
    commander_discord_user_id: commanderId,
  });

  it("resolves an exact linked channel without Hosted Room access", async () => {
    mocks.roomsAccess.mockResolvedValue(false);
    mocks.query.mockResolvedValue({ rows: [{ guild_id: guildId,
      session_json: personalSession() }] });
    await expect(requirePersonalDiscordStreamDestination({
      profileId, sessionId: personalSessionId,
    })).resolves.toEqual({ guildId, channelId });
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining(
      "WHERE session_id=$1 AND linked_profile_id=$2"),
    [personalSessionId, profileId]);
    expect(mocks.roomsAccess).not.toHaveBeenCalled();
    expect(mocks.membership).not.toHaveBeenCalled();
  });

  it("routes the distinct personal stream key through linked-session ownership", async () => {
    const personalStreamId = discordPersonalStreamId(personalSessionId);
    expect(personalStreamId).toBeTruthy();
    expect(helixSharedLiveRoomIdSchema.safeParse(personalStreamId).success).toBe(false);
    mocks.roomsAccess.mockResolvedValue(false);
    mocks.query.mockResolvedValue({ rows: [{ guild_id: guildId,
      session_json: personalSession() }] });
    await expect(requireDiscordStreamOwner(profileId, personalStreamId!))
      .resolves.toEqual({ guildId, channelId });
    expect(mocks.roomsAccess).not.toHaveBeenCalled();
    expect(mocks.membership).not.toHaveBeenCalled();
    await expect(requireDiscordStreamOwner(profileId,
      "discord_personal_stream:invalid"))
      .rejects.toMatchObject({ code: "discord_stream_personal_session_invalid" });
  });

  it("inspects the personal stream ledger without a Hosted Room", async () => {
    const personalStreamId = discordPersonalStreamId(personalSessionId)!;
    mocks.roomsAccess.mockResolvedValue(false);
    mocks.query.mockResolvedValueOnce({ rows: [{ guild_id: guildId,
      session_json: personalSession() }] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(inspectDiscordStream({ profileId,
      roomId: personalStreamId })).resolves.toMatchObject({
      room_id: personalStreamId,
      destination: { guild_id: guildId, channel_id: channelId },
      active: false, revision: 0,
    });
    expect(mocks.roomsAccess).not.toHaveBeenCalled();
    expect(mocks.membership).not.toHaveBeenCalled();
  });

  it("exposes only a delivered message for the current stream revision and channel", async () => {
    const personalStreamId = discordPersonalStreamId(personalSessionId)!;
    const messageId = "333333333333333333";
    const sourceRef = "codex-thread:11111111-1111-4111-8111-111111111111";
    const state = { profile_id: profileId, room_id: personalStreamId,
      guild_id: guildId, channel_id: channelId, device_ref: "desktop:owner",
      revision: 3, active: true, source_mode: "selected",
      source_refs: [sourceRef], last_discord_message_id: messageId,
      approval_id: "approval:exact", approval_expires_at: new Date(Date.now() + 60_000),
      approval_duration_hours: 1 };
    mocks.query.mockResolvedValueOnce({ rows: [{ guild_id: guildId,
      session_json: personalSession() }] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rows: [state] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ discord_message_id: messageId,
        source_ref: sourceRef, stream_revision: 3, guild_id: guildId,
        channel_id: channelId, completed_at: new Date("2026-10-20T12:00:00Z") }] });
    const inspected = await inspectDiscordStream({ profileId, roomId: personalStreamId });
    expect(inspected).toMatchObject({ approval_destination_matches_current: true,
      last_delivery: { discord_message_id: messageId, source_ref: sourceRef,
        revision: 3, guild_id: guildId, channel_id: channelId,
        delivered_at: "2026-10-20T12:00:00.000Z" } });
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining(
      "stream_revision=$4 AND guild_id=$5 AND channel_id=$6"),
    [profileId, personalStreamId, messageId, 3, guildId, channelId]);
  });

  it("does not expose a prior delivery after the linked destination changes", async () => {
    const personalStreamId = discordPersonalStreamId(personalSessionId)!;
    mocks.query.mockResolvedValueOnce({ rows: [{ guild_id: guildId,
      session_json: personalSession() }] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rows: [{ guild_id: guildId,
        channel_id: "444444444444444444", active: true, revision: 3,
        last_discord_message_id: "333333333333333333", source_mode: "selected",
        source_refs: [], approval_expires_at: new Date(Date.now() + 60_000),
        approval_duration_hours: 1 }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(inspectDiscordStream({ profileId, roomId: personalStreamId }))
      .resolves.toMatchObject({ approval_destination_matches_current: false,
        last_delivery: null });
    expect(mocks.query).toHaveBeenCalledTimes(4);
  });

  it("rejects a missing, stale or mismatched owner link", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ guild_id: guildId,
        session_json: { ...personalSession(), status: "ended" } }] })
      .mockResolvedValueOnce({ rows: [{ guild_id: guildId,
        session_json: { ...personalSession(), linked_profile_id: "other" } }] });
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(requirePersonalDiscordStreamDestination({
        profileId, sessionId: personalSessionId,
      })).rejects.toMatchObject({ code: "discord_stream_personal_channel_not_bound" });
    }
  });

  it("rejects malformed targets and unbound Discord identities", async () => {
    await expect(requirePersonalDiscordStreamDestination({
      profileId, sessionId: "shared_realtime_room:wrong-kind",
    })).rejects.toMatchObject({ code: "discord_stream_personal_session_invalid" });
    expect(mocks.query).not.toHaveBeenCalled();
    mocks.query.mockResolvedValue({ rows: [{ guild_id: guildId,
      session_json: { ...personalSession(), commander_discord_user_id: null } }] });
    await expect(requirePersonalDiscordStreamDestination({
      profileId, sessionId: personalSessionId,
    })).rejects.toMatchObject({ code: "discord_stream_personal_channel_not_bound" });
  });
});

describe("Discord stream proposal boundary", () => {
  const proposerRef = "oauth-client:stream-controller";
  const bLink = "codex://threads/01a03464-1f5e-7f93-bd17-e4ca8a0bec9e";

  it("rejects a proposal from a non-owner before writing it", async () => {
    mocks.membership.mockResolvedValueOnce({ role: "member", presence: "present",
      roomStatus: "open" });
    await expect(proposeDiscordStream({ profileId, roomId, proposerRef,
      request: { mode: "selected", chat_links: [bLink] } }))
      .rejects.toMatchObject({ code: "discord_stream_owner_absent" });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("returns only a pending receipt for an exact-link proposal", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ session_json: session() }] })
      .mockResolvedValueOnce({ rows: [] });
    const result = await proposeDiscordStream({ profileId, roomId, proposerRef,
      request: { mode: "selected", chat_links: [bLink] } });
    expect(result).toMatchObject({ ok: true, status: "pending_owner_approval",
      transcript_included: false, source_catalog_included: false });
    expect(mocks.query.mock.calls[1][1]).toEqual(expect.arrayContaining([profileId,
      roomId, proposerRef, JSON.stringify({ mode: "selected", chat_links: [bLink] })]));
  });

  it("reports an expired proposal without exposing its source catalog", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ status: "pending",
      expires_at: "2020-01-01T00:00:00.000Z" }] });
    await expect(inspectDiscordStreamProposal({ profileId, roomId, proposerRef,
      requestId: "request-1" })).resolves.toMatchObject({ status: "expired",
      transcript_included: false, source_catalog_included: false });
  });

  it("does not reveal another client's proposal", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [] });
    await expect(inspectDiscordStreamProposal({ profileId, roomId, proposerRef,
      requestId: "another-client-request" })).rejects.toMatchObject({
      code: "discord_stream_proposal_unavailable", status: 404,
    });
    expect(mocks.query.mock.calls[0][1]).toEqual([
      "another-client-request", profileId, roomId, proposerRef,
    ]);
  });
});
