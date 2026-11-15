import { beforeEach, describe, expect, it } from "vitest";
import {
  createReadySharedRealtimeRoom,
  createSharedRealtimeRoomTestApp,
  resetSharedRealtimeRoomRouteTestState,
  signInSharedRealtimeRoomTestAgent,
} from "./route-harness";
import { FriendStreamStore } from "../../../helix-social/friend-stream-store";

describe("Shared Realtime room participant routes", () => {
  beforeEach(async () => {
    await resetSharedRealtimeRoomRouteTestState();
  });

  it.each(["publisher", "recipient"] as const)("cuts off Friends delivery when the %s withdraws through the room route", async departing => {
    const app = createSharedRealtimeRoomTestApp();
    const owner = await signInSharedRealtimeRoomTestAgent({ app,
      profileId: `profile:stream-owner-${departing}`, displayName: "Owner" });
    const guest = await signInSharedRealtimeRoomTestAgent({ app,
      profileId: `profile:stream-guest-${departing}`, displayName: "Guest" });
    const roomId = await createReadySharedRealtimeRoom({ owner, guest, title: "Room stream withdrawal" });
    const publisher = departing === "publisher" ? guest : owner;
    const recipient = departing === "recipient" ? guest : owner;
    // Hold only the stream clock fixed: loss of access must come from persisted
    // membership, not expiry or a mocked audience decision.
    const now = Date.now();
    const streams = new FriendStreamStore(undefined, () => now);
    const publication = await streams.start(publisher.profileId, publisher.sessionId, {
      source: { kind: "codex", ref: "codex-thread:11111111-1111-4111-8111-111111111111", title: "Fabric sensor test" },
      audience: { kind: "room", room_id: roomId }, installation_id: "publisher-node",
    });
    const event = `withdrawal-${departing}`;
    await streams.publish(publisher.profileId, publisher.sessionId, {
      revision: publication!.revision, installation_id: "publisher-node", event_key: event,
      text: "Testing membership cutoff; no game action requested.", content_kind: "assistant", imported: false,
    });
    const receivers = [
      { destination: { kind: "codex" as const, ref: "test-binding", epoch: 1, conversation_id: "test-chat" }, mode: "follow" as const },
      { destination: { kind: "agent_api" as const, ref: "test-owned-run" }, mode: "once" as const },
    ];
    const subscriptions = [];
    for (const receiver of receivers) {
      const subscription = await streams.follow(recipient.profileId, {
        publisher_id: publisher.profileId, expected_revision: publication!.revision,
        expected_event_key: event, installation_id: "recipient-node", ...receiver,
      });
      subscriptions.push(subscription);
      expect(await streams.pickup(recipient.profileId, receiver.destination, "recipient-node"))
        .toMatchObject([{ preview: { event_key: event, publisher_id: publisher.profileId }, execution_authority: false }]);
    }
    const room = await guest.agent.get(`/api/agi/realtime/rooms/${roomId}`).expect(200);
    await guest.agent.post(`/api/agi/realtime/rooms/${roomId}/leave-participant`)
      .send({ participant_only: true, expected_participant_id: room.body.room.self_participant_id }).expect(200);
    expect(await streams.preview(recipient.profileId, publisher.profileId)).toBeNull();
    for (const [i, receiver] of receivers.entries()) {
      await expect(streams.acknowledge(recipient.profileId, receiver.destination, "recipient-node", subscriptions[i].id, event))
        .rejects.toMatchObject({ code: "friend_stream_unavailable", statusCode: 403 });
      expect(await streams.pickup(recipient.profileId, receiver.destination, "recipient-node")).toEqual([]);
    }
    expect(await streams.subscriptions(recipient.profileId)).toEqual([]);
    const invite = await owner.agent.post(`/api/agi/realtime/rooms/${roomId}/invites`).expect(201);
    await guest.agent.post("/api/agi/realtime/rooms/join").send({ invite_code: invite.body.invite_code }).expect(200);
    expect(await streams.preview(recipient.profileId, publisher.profileId)).toMatchObject({ event_key: event });
    // Rejoining restores audience eligibility, not an already-removed follow.
    for (const receiver of receivers)
      expect(await streams.pickup(recipient.profileId, receiver.destination, "recipient-node")).toEqual([]);
  });

  it("binds participant-only withdrawal to the reviewed member and allows a fresh invited rejoin", async () => {
    const app = createSharedRealtimeRoomTestApp();
    const owner = await signInSharedRealtimeRoomTestAgent({ app,
      profileId: "profile:withdraw-owner", displayName: "Owner" });
    const guest = await signInSharedRealtimeRoomTestAgent({ app,
      profileId: "profile:withdraw-guest", displayName: "Guest" });
    const roomId = await createReadySharedRealtimeRoom({ owner, guest, title: "Participant withdrawal" });
    const initial = await guest.agent.get(`/api/agi/realtime/rooms/${roomId}`).expect(200);
    const participantId = initial.body.room.self_participant_id;
    const body = { participant_only: true, expected_participant_id: participantId };
    const url = `/api/agi/realtime/rooms/${roomId}/leave-participant`;
    // A browser switched to the owner must never turn a member withdrawal into room closure.
    await owner.agent.post(url).send(body).expect(403);
    await owner.agent.post(url).send({}).expect(400);
    await owner.agent.post(`${url}/`).send({}).expect(400);
    await guest.agent.post(url).send({ ...body, expected_participant_id: "another-member" }).expect(403);
    await guest.agent.post(url).send({ participant_only: true }).expect(400);
    await guest.agent.post(url).send({ ...body, participant_only: false }).expect(400);
    const preserved = await guest.agent.get(`/api/agi/realtime/rooms/${roomId}`).expect(200);
    expect(preserved.body.room.status).not.toBe("closed");
    expect(preserved.body.room.participants.filter((p: { presence: string }) => p.presence !== "left"))
      .toHaveLength(2);
    const left = await guest.agent.post(url).send(body).expect(200);
    expect(left.body).toMatchObject({ ok: true, room: null });
    await guest.agent.get(`/api/agi/realtime/rooms/${roomId}`).expect(404);
    const remaining = await owner.agent.get(`/api/agi/realtime/rooms/${roomId}`).expect(200);
    expect(remaining.body.room.status).not.toBe("closed");
    const invite = await owner.agent.post(`/api/agi/realtime/rooms/${roomId}/invites`).expect(201);
    await guest.agent.post("/api/agi/realtime/rooms/join")
      .send({ invite_code: invite.body.invite_code }).expect(200);
    const rejoined = await guest.agent.get(`/api/agi/realtime/rooms/${roomId}`).expect(200);
    expect(rejoined.body.room.participants.find((p: { participant_id: string }) =>
      p.participant_id === rejoined.body.room.self_participant_id).consent.microphone_to_model).toBe(false);
  });

  it("lets each account change only its own grants and treats away as not ready", async () => {
    const app = createSharedRealtimeRoomTestApp();
    const owner = await signInSharedRealtimeRoomTestAgent({
      app,
      profileId: "profile:consent-owner",
      displayName: "Consent Owner",
    });
    const guest = await signInSharedRealtimeRoomTestAgent({
      app,
      profileId: "profile:consent-guest",
      displayName: "Consent Guest",
    });
    const roomId = await createReadySharedRealtimeRoom({
      owner,
      guest,
      title: "Consent ownership",
    });
    const initial = await owner.agent.get(`/api/agi/realtime/rooms/${roomId}`).expect(200);
    const guestParticipant = initial.body.room.participants.find(
      (participant: { role: string }) => participant.role === "participant",
    );

    await owner.agent
      .patch(`/api/agi/realtime/rooms/${roomId}/consent`)
      .send({
        participant_id: guestParticipant.participant_id,
        profile_id: guest.profileId,
        consent: { screen_to_model: true },
      })
      .expect(200);
    const observed = await guest.agent.get(`/api/agi/realtime/rooms/${roomId}`).expect(200);
    const ownerProjection = observed.body.room.participants.find(
      (participant: { role: string }) => participant.role === "owner",
    );
    const guestProjection = observed.body.room.participants.find(
      (participant: { role: string }) => participant.role === "participant",
    );
    expect(ownerProjection.consent.screen_to_model).toBe(true);
    expect(guestProjection.consent.screen_to_model).toBe(false);

    const away = await guest.agent
      .post(`/api/agi/realtime/rooms/${roomId}/presence`)
      .send({ presence: "away", participant_id: ownerProjection.participant_id })
      .expect(200);
    expect(away.body.room.readiness.ready).toBe(false);
    expect(away.body.room.participants.find(
      (participant: { role: string }) => participant.role === "owner",
    ).presence).toBe("present");
  });

  it("degrades after a participant leaves and closes when the owner leaves", async () => {
    const app = createSharedRealtimeRoomTestApp();
    const owner = await signInSharedRealtimeRoomTestAgent({
      app,
      profileId: "profile:leave-owner",
      displayName: "Leave Owner",
    });
    const guest = await signInSharedRealtimeRoomTestAgent({
      app,
      profileId: "profile:leave-guest",
      displayName: "Leave Guest",
    });
    const roomId = await createReadySharedRealtimeRoom({
      owner,
      guest,
      title: "Leave lifecycle",
    });
    await owner.agent
      .post(`/api/agi/realtime/rooms/${roomId}/runtime/reserve`)
      .send({ model: "gpt-realtime-2.1" })
      .expect(200);

    await guest.agent.post(`/api/agi/realtime/rooms/${roomId}/leave`).expect(200);
    const degraded = await owner.agent.get(`/api/agi/realtime/rooms/${roomId}`).expect(200);
    expect(degraded.body.room.runtime.state).toBe("degraded");

    const closed = await owner.agent
      .post(`/api/agi/realtime/rooms/${roomId}/leave`)
      .expect(200);
    expect(closed.body.room?.status ?? "closed").toBe("closed");
  });
});
