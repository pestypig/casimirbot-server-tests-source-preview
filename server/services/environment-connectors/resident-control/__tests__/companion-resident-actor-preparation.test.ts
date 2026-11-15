import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SetupContractStore } from
  "../../../local-supervisor/setup-contract-store";
import { CompanionResidentActorPreparation } from
  "../companion-resident-actor-preparation";
import { CompanionResidentSession } from "../companion-resident-session";
import { minecraftObservedActorRef } from
  "../../events/minecraft-observed-actor-ref";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0))
  rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const now = Date.now();
  const directory = mkdtempSync(path.join(tmpdir(), "resident-actor-"));
  directories.push(directory);
  const store = new SetupContractStore(() => now);
  const identity = { profileRef: "profile:resident",
    accountSessionId: "account:resident",
    nativeSessionCreatedAt: new Date(now).toISOString(),
    deviceRef: "device:resident", executableSha256: "a".repeat(64),
    packageSha256: "b".repeat(64), mcpClientRef: "client:resident",
    continuationRef: "task:codex",
    supervisorClientSessionRef: "supervisor:resident",
    supervisorAccountSessionId: "supervisor-session:resident" };
  const sourceId = "source:resident";
  const ownerUuid = "11111111-1111-4111-8111-111111111111";
  const hostedRoomRef =
    "shared_realtime_room:79989989-5afb-4d92-9b27-01eb217992ac";
  const scope: ConstructorParameters<typeof CompanionResidentActorPreparation>[1]["scope"] = {
    branch: "companion_resident_session",
    hosted_room_ref: hostedRoomRef,
    local_room_ref: "shared_realtime_room:3577b91c-ee9a-44cd-a363-f58ad3b87dac",
    environment_binding_ref: "environment:resident", world_ref: "world:resident",
    companion_ref: "companion:resident", incarnation_ref: "incarnation:resident",
    owner_player_ref: minecraftObservedActorRef({ roomId: hostedRoomRef,
      sourceId, worldId: "world:resident", stableActorId: ownerUuid })!,
    capabilities: ["follow", "native_place"],
    protected_box: { min: { x: -2, y: 63, z: -2 },
      max: { x: 2, y: 68, z: 2 } }, duration_seconds: 3_600 as const,
    player_control_enabled: false as const, force_load_enabled: false as const };
  const proposal = store.propose({ identity, intent: {
    schema: "helix.setup_contract_intent.v1",
    request_id: "e45e34b9-c425-4fc2-946f-b2dd71ee83d0",
    declared_task_summary: "Resident companion session",
    requested_lease_seconds: 3_600, scopes: [scope] } });
  store.approveOwner({ requestId: proposal.intent.request_id,
    owner: { profileRef: identity.profileRef,
      accountSessionId: identity.accountSessionId,
      deviceRef: identity.deviceRef,
      executableSha256: identity.executableSha256,
      packageSha256: identity.packageSha256 },
    expectedRevision: proposal.reviewRevision });
  const review = { requestId: proposal.intent.request_id, identity, scope };
  const session = CompanionResidentSession.createReviewed(directory, review,
    store, new Date(now));
  let sourceCurrent = true;
  let currentSourceId = sourceId;
  let sourceEpoch = "epoch:resident";
  const world = () => ({ worldName: "reee hamtar",
    dimensionId: "minecraft:the_nether",
    sourceId: currentSourceId, ownerUuid,
    spawn: { x: 8, y: 64, z: 8 },
    facts: { sessionId: session.inspect().session_id,
      worldId: scope.world_ref, companionId: scope.companion_ref,
      incarnationId: scope.incarnation_ref,
      ownerReviewRef: session.inspect().owner_review_ref,
      capabilities: [...scope.capabilities],
      hostedRoomRef: scope.hosted_room_ref,
      localRoomRef: scope.local_room_ref,
      environmentBindingRef: scope.environment_binding_ref,
      ownerPlayerRef: scope.owner_player_ref, sourceCurrent,
      authorityCurrent: true, worldLoaded: true, playerSafe: true,
      manualOverrideInactive: true } });
  const current = () => ({ bindingId: "binding:resident",
    sourceId: world().sourceId, worldId: scope.world_ref,
    expiresAtMs: sourceCurrent ? now + 120_000 : now,
    commandAuthorityCurrent: false,
    producerEpochRef: sourceEpoch,
    sourceAdmissionRef: "admission:resident", observedAtMs: now });
  const preparation = new CompanionResidentActorPreparation(session, review,
    store, async () => current(), () => now);
  const report = (active = true) => ({
    session_id: session.inspect().session_id,
    review_id: session.inspect().owner_review_ref,
    world_id: scope.world_ref, incarnation_id: scope.incarnation_ref,
    owner_uuid: world().ownerUuid,
    actor_uuid: "22222222-2222-4222-8222-222222222222",
    actor_position: { x: 8, y: 64, z: 8 },
    owner_position: { x: 5, y: 64, z: 5 },
    active, owner_safe: active, observed_at_ms: now });
  const native = () => ({ source_id: world().sourceId,
    world_id: scope.world_ref, world_name: world().worldName,
    dimension_id: world().dimensionId, owner_uuid: world().ownerUuid,
    spawn: world().spawn });
  return { preparation, session, report, native, now, world, current,
    review, store,
    loseSource: () => { sourceCurrent = false; },
    rotateSource: () => { currentSourceId = "source:other"; },
    rotateEpoch: () => { sourceEpoch = "epoch:other"; } };
}

async function delayedPublicationFixture() {
  const f = fixture();
  let delayed = false;
  const pending: Array<(value: ReturnType<typeof f.current>) => void> = [];
  const preparation = new CompanionResidentActorPreparation(f.session,
    f.review, f.store, async () => {
      if (!delayed) return f.current();
      return new Promise<ReturnType<typeof f.current>>(resolve => {
        pending.push(resolve);
      });
    }, () => f.now);
  const ticket = await preparation.prepare();
  const claimed = await preparation.claim(ticket.claimCode, f.native());
  delayed = true;
  return { f, preparation, claimed,
    finish: (index: number) => pending[index](f.current()),
    stopDelaying: () => { delayed = false; } };
}

describe("resident actor preparation", () => {
  it("does not overwrite a newer status when source reads finish out of order", async () => {
    const p = await delayedPublicationFixture();
    const older = p.preparation.publish(p.claimed.statusCredential, {
      ...p.f.report(), observed_at_ms: p.f.now - 1,
      actor_position: { x: 7, y: 64, z: 8 },
    });
    const newer = p.preparation.publish(p.claimed.statusCredential, p.f.report());
    p.finish(1);
    await newer;
    p.finish(0);
    await expect(older).rejects.toThrow("resident_actor_status_denied");
    p.stopDelaying();
    expect(await p.preparation.readPositions()).toMatchObject({
      actor: { x: 8, y: 64, z: 8 }, observedAtMs: p.f.now,
    });
  });

  it("pins the first accepted actor across concurrent initial status reports", async () => {
    const p = await delayedPublicationFixture();
    const first = p.preparation.publish(p.claimed.statusCredential, p.f.report());
    const other = p.preparation.publish(p.claimed.statusCredential, {
      ...p.f.report(), actor_uuid: "33333333-3333-4333-8333-333333333333",
    });
    p.finish(0);
    await first;
    p.finish(1);
    await expect(other).rejects.toThrow("resident_actor_status_denied");
    p.stopDelaying();
    expect(await p.preparation.readCurrent()).toMatchObject({
      actorUuid: p.f.report().actor_uuid,
    });
  });

  it("rejects status publication when owner review is revoked during the source read", async () => {
    const p = await delayedPublicationFixture();
    const publication = p.preparation.publish(p.claimed.statusCredential, p.f.report());
    const identity = p.f.review.identity;
    p.f.store.revokeOwner({ requestId: p.f.review.requestId, owner: {
      profileRef: identity.profileRef, accountSessionId: identity.accountSessionId,
      deviceRef: identity.deviceRef, executableSha256: identity.executableSha256,
      packageSha256: identity.packageSha256,
    } });
    p.finish(0);
    await expect(publication).rejects.toThrow();
    p.stopDelaying();
    await expect(p.preparation.readCurrent()).rejects.toThrow();
  });

  it("claims once, then exposes only a fresh exact actor", async () => {
    const f = fixture();
    const ticket = await f.preparation.prepare();
    await expect(f.preparation.claim("wrong-code", f.native())).rejects.toThrow(
      "resident_actor_claim_unavailable");
    const claimed = await f.preparation.claim(ticket.claimCode, f.native());
    expect(claimed.scope).toMatchObject({ world_name: "reee hamtar",
      source_id: "source:resident",
      capabilities: ["follow", "native_place"] });
    expect(claimed.scope).not.toHaveProperty("environment_binding_ref");
    await expect(f.preparation.readCurrent()).rejects.toThrow(
      "resident_actor_not_current");
    await f.preparation.publish(claimed.statusCredential, f.report());
    expect(await f.preparation.readCurrent()).toMatchObject({
      actorUuid: f.report().actor_uuid, sourceId: "source:resident" });
    expect(await f.preparation.readPositions()).toEqual({
      actor: { x: 8, y: 64, z: 8 },
      owner: { x: 5, y: 64, z: 5 }, observedAtMs: f.now });
    await expect(f.preparation.readInventory()).rejects.toThrow(
      "resident_actor_inventory_unavailable");
    await f.preparation.publish(claimed.statusCredential, {
      ...f.report(), actor_inventory: { "minecraft:cobblestone": 3 } });
    expect(await f.preparation.readInventory()).toEqual({
      counts: { "minecraft:cobblestone": 3 }, observedAtMs: f.now });
    await expect(f.preparation.claim(ticket.claimCode, f.native())).rejects.toThrow(
      "resident_actor_claim_unavailable");
    await f.preparation.publish(claimed.statusCredential, f.report(false));
    await expect(f.preparation.readCurrent()).rejects.toThrow(
      "resident_actor_not_current");
    await expect(f.preparation.readPositions()).rejects.toThrow(
      "resident_actor_position_unavailable");
    await expect(f.preparation.readInventory()).rejects.toThrow(
      "resident_actor_inventory_unavailable");
  });

  it("rejects changed world, identity, and stopped session", async () => {
    const lost = fixture();
    lost.loseSource();
    await expect(lost.preparation.prepare()).rejects.toThrow(
      "resident_actor_world_not_current");
    const wrongPlayerSource = fixture();
    wrongPlayerSource.rotateSource();
    const wrongSourceTicket = await wrongPlayerSource.preparation.prepare();
    await expect(wrongPlayerSource.preparation.claim(
      wrongSourceTicket.claimCode, wrongPlayerSource.native()))
      .rejects.toThrow("resident_actor_claim_unavailable");
    const rotatedDuringClaim = fixture();
    const rotatedTicket = await rotatedDuringClaim.preparation.prepare();
    rotatedDuringClaim.rotateSource();
    await expect(rotatedDuringClaim.preparation.claim(
      rotatedTicket.claimCode, rotatedDuringClaim.native())).rejects.toThrow(
        "resident_actor_claim_unavailable");
    const forgedNative = fixture();
    const forgedTicket = await forgedNative.preparation.prepare();
    await expect(forgedNative.preparation.claim(forgedTicket.claimCode,
      { ...forgedNative.native(), owner_uuid:
        "22222222-2222-4222-8222-222222222222" })).rejects.toThrow(
          "resident_actor_claim_unavailable");
    const protectedSpawn = fixture();
    const protectedTicket = await protectedSpawn.preparation.prepare();
    await expect(protectedSpawn.preparation.claim(
      protectedTicket.claimCode, { ...protectedSpawn.native(),
        spawn: { x: 0, y: 64, z: 0 } })).rejects.toThrow(
          "resident_actor_claim_unavailable");
    const changed = fixture();
    const ticket = await changed.preparation.prepare();
    const claimed = await changed.preparation.claim(ticket.claimCode,
      changed.native());
    await expect(changed.preparation.publish(claimed.statusCredential,
      { ...changed.report(), actor_uuid: "not-a-uuid" })).rejects.toThrow(
      "resident_actor_status_denied");
    changed.session.stop();
    await expect(changed.preparation.publish(claimed.statusCredential,
      changed.report())).rejects.toThrow();
  });

  it("drops a claimed actor when the source rotates after its status", async () => {
    const f = fixture();
    const ticket = await f.preparation.prepare();
    const claimed = await f.preparation.claim(ticket.claimCode, f.native());
    await f.preparation.publish(claimed.statusCredential, f.report());
    f.rotateSource();
    await expect(f.preparation.readCurrent()).rejects.toThrow(
      "resident_actor_not_current");
  });

  it("holds native admission when Fabric reports the owner unsafe", async () => {
    const f = fixture();
    const ticket = await f.preparation.prepare();
    const claimed = await f.preparation.claim(ticket.claimCode, f.native());
    await f.preparation.publish(claimed.statusCredential,
      { ...f.report(), owner_safe: false });
    await expect(f.preparation.readCurrent()).rejects.toThrow(
      "resident_actor_not_current");
  });

  it("rejects an adapter epoch change without a new actor preparation", async () => {
    const f = fixture();
    const ticket = await f.preparation.prepare();
    f.rotateEpoch();
    await expect(f.preparation.claim(ticket.claimCode, f.native()))
      .rejects.toThrow("resident_actor_claim_unavailable");
  });

  it("rejects source rotation during the current actor read", async () => {
    const f = fixture();
    let reads = 0;
    const guarded = new CompanionResidentActorPreparation(f.session,
      f.review, f.store, async () => {
        const source = f.current();
        if (++reads === 5) f.rotateEpoch();
        return source;
      }, () => f.now);
    const ticket = await guarded.prepare();
    const claimed = await guarded.claim(ticket.claimCode, f.native());
    await guarded.publish(claimed.statusCredential, f.report());
    await expect(guarded.readCurrent()).rejects.toThrow(
      "resident_actor_not_current");
  });

  it("does not expose a live actor when Stop wins the source read", async () => {
    const f = fixture();
    let reads = 0;
    const guarded = new CompanionResidentActorPreparation(f.session,
      f.review, f.store, async () => {
        const source = f.current();
        if (++reads === 5) f.session.stop();
        return source;
      }, () => f.now);
    const ticket = await guarded.prepare();
    const claimed = await guarded.claim(ticket.claimCode, f.native());
    await guarded.publish(claimed.statusCredential, f.report());
    await expect(guarded.readCurrent()).rejects.toThrow(
      "resident_actor_not_current");
  });

  it("drops a status report when Stop arrives during its world read", async () => {
    const f = fixture();
    let reads = 0;
    let finish!: (value: ReturnType<typeof f.current>) => void;
    const delayed = new CompanionResidentActorPreparation(f.session,
      f.review, f.store, async () => {
        if (++reads < 4) return f.current();
        return new Promise(resolve => { finish = resolve; });
      }, () => f.now);
    const ticket = await delayed.prepare();
    const claimed = await delayed.claim(ticket.claimCode, f.native());
    const publication = delayed.publish(claimed.statusCredential,
      f.report());
    f.session.stop();
    finish(f.current());
    await expect(publication).rejects.toThrow("resident_actor_status_denied");
    await expect(delayed.readCurrent()).rejects.toThrow(
      "resident_actor_not_current");
  });
});
