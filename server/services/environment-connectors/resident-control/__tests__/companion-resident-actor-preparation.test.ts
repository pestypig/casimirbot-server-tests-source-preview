import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SetupContractStore } from
  "../../../local-supervisor/setup-contract-store";
import { CompanionResidentActorPreparation, residentEquipEvidence, residentHandoffEvidence,
  residentMiningEvidence } from
  "../companion-resident-actor-preparation";
import { CompanionResidentSession } from "../companion-resident-session";
import { startReviewedDesktopCompanionResidentNativeRuntime } from
  "../companion-resident-desktop-native-runtime";
import { CompanionResidentNativeMailbox } from "../companion-resident-native-mailbox";
import { minecraftObservedActorRef, minecraftWorldPlayerRef } from
  "../../events/minecraft-observed-actor-ref";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0))
  rmSync(directory, { recursive: true, force: true }); });

it("requires the exact direction, item, count, identity and freshness of a recovered handoff", () => {
  const effectId = "a99ad1e1-2ae4-4bdc-a31b-665316dcd8f7";
  const now = new Date("2026-11-29T12:00:00Z");
  const effect = { kind: "receive_items" as const, item: "minecraft:cobblestone", count: 5 };
  const hash = "sha256:" + "a".repeat(64);
  const receipt = { effect_id: effectId, ...effect, revision: 1,
    state_hash: hash, observedAtMs: now.getTime() };
  expect(residentHandoffEvidence(receipt, effectId, effect, now)).toBe(
    "native:handoff:transfer_from_owner:minecraft:cobblestone:5:1:" + hash);
  expect(residentHandoffEvidence({ ...receipt, kind: "return_items" }, effectId, effect, now)).toBeNull();
  expect(residentHandoffEvidence({ ...receipt, item: "minecraft:dirt" }, effectId, effect, now)).toBeNull();
  expect(residentHandoffEvidence({ ...receipt, count: 6 }, effectId, effect, now)).toBeNull();
  expect(residentHandoffEvidence(receipt, "another-effect", effect, now)).toBeNull();
  expect(residentHandoffEvidence({ ...receipt, observedAtMs: now.getTime() - 2_001 },
    effectId, effect, now)).toBeNull();
});

function fixture(stable = false, localCommand = false) {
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
  const scope: Parameters<SetupContractStore["approvedCompanionResidentSessionScope"]>[0]["scope"] = {
    branch: "companion_resident_session",
    hosted_room_ref: hostedRoomRef,
    local_room_ref: "shared_realtime_room:3577b91c-ee9a-44cd-a363-f58ad3b87dac",
    environment_binding_ref: "environment:resident", world_ref: "world:resident",
    companion_ref: "companion:resident", incarnation_ref: "incarnation:resident",
    owner_player_ref: stable ? minecraftWorldPlayerRef("world:resident", ownerUuid)!
      : minecraftObservedActorRef({ roomId: hostedRoomRef,
        sourceId, worldId: "world:resident", stableActorId: ownerUuid })!,
    capabilities: localCommand ? ["command_build"] : ["follow", "native_place"],
    protected_box: { min: { x: -2, y: 63, z: -2 },
      max: { x: 2, y: 68, z: 2 } }, duration_seconds: 3_600 as const,
    player_control_enabled: false as const, force_load_enabled: false as const };
  const approve = (requestId: string, selected: typeof scope) => {
    const proposal = store.propose({ identity, intent: {
      schema: "helix.setup_contract_intent.v1", request_id: requestId,
      declared_task_summary: "Resident companion session",
      requested_lease_seconds: 3_600, scopes: [selected],
    } });
    store.approveOwner({ requestId, owner: identity, expectedRevision: proposal.reviewRevision });
    return { requestId, identity, scope: selected };
  };
  const review = approve("e45e34b9-c425-4fc2-946f-b2dd71ee83d0", scope);
  const session = CompanionResidentSession.createReviewed(directory, review,
    store, new Date(now));
  let sourceCurrent = true;
  let currentSourceId = sourceId;
  let currentBindingId = "binding:resident";
  let sourceEpoch = "epoch:resident";
  const world = () => ({ worldName: "fixture world",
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
  const current = () => ({ bindingId: currentBindingId,
    sourceId: world().sourceId, worldId: scope.world_ref,
    expiresAtMs: sourceCurrent ? now + 120_000 : now,
    commandAuthorityCurrent: localCommand,
    ...(localCommand ? { localCommandTarget: { roomId: scope.local_room_ref,
      worldId: scope.world_ref, environmentBindingId: "environment:local",
      bindingId: "binding:local", sourceId: "source:local" } } : {}),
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
    directory, review, store, approve,
    loseSource: () => { sourceCurrent = false; },
    rotateSource: () => { currentSourceId = "source:other"; },
    rotateBinding: () => { currentBindingId = "binding:other"; },
    rotateEpoch: () => { sourceEpoch = "epoch:other"; } };
}

async function slowSourceFixture() {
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
  return { f, preparation, claimed, pending,
    finish: () => pending.shift()!(f.current()),
    stopDelaying: () => { delayed = false; } };
}

describe("resident actor preparation", () => {
  it("issues the ticket using a fresh second observation after a slow read", async () => {
    const f = fixture();
    let now = f.now;
    let reads = 0;
    const preparation = new CompanionResidentActorPreparation(f.session, f.review,
      f.store, async () => {
        if (++reads === 2) now += 16_000;
        return { ...f.current(), observedAtMs: now };
      }, () => now);
    await expect(preparation.prepare()).resolves.toMatchObject({
      expiresAtMs: f.now + 16_000 + 120_000,
    });
    expect(reads).toBe(2);
  });

  it("rejects a changed source binding even if the second observation is fresh", async () => {
    const f = fixture();
    let reads = 0;
    const preparation = new CompanionResidentActorPreparation(f.session, f.review,
      f.store, async () => {
        if (++reads === 2) f.rotateBinding();
        return f.current();
      }, () => f.now);
    await expect(preparation.prepare()).rejects.toThrow("resident_actor_world_not_current");
  });

  it("requires the exact gear swap including the previous item's measured wear", () => {
    const at = new Date("2026-11-29T22:00:00Z");
    const effectId = "11111111-1111-4111-8111-111111111111";
    const effect = { kind: "equip" as const, item: "minecraft:iron_boots", equipment: "feet" as const,
      slot: 6, expected_equipped: { item: "minecraft:leather_boots", damage: 2 } };
    const receipt = { effect_id: effectId, item: effect.item, equipment: effect.equipment, slot: effect.slot,
      expected_equipped: effect.expected_equipped, revision: 7,
      state_hash: `sha256:${"a".repeat(64)}`, observedAtMs: at.getTime() };
    expect(residentEquipEvidence(receipt, effectId, effect, at)).toBe(
      `native:equip:feet:minecraft:iron_boots:7:${receipt.state_hash}:swapped`);
    expect(residentEquipEvidence({ ...receipt, expected_equipped: undefined }, effectId, effect, at)).toBeNull();
    expect(residentEquipEvidence({ ...receipt, expected_equipped: { ...receipt.expected_equipped, damage: 3 } },
      effectId, effect, at)).toBeNull();
    expect(residentEquipEvidence({ ...receipt, slot: 5 }, effectId, effect, at)).toBeNull();
    expect(residentEquipEvidence({ ...receipt, observedAtMs: at.getTime() - 2_001 }, effectId, effect, at)).toBeNull();
  });
  it("requires the exact mined block, tool, target, effect and a fresh observation", () => {
    const at = new Date("2026-11-29T22:00:00Z");
    const effectId = "11111111-1111-4111-8111-111111111111";
    const target = { x: -10, y: 33, z: 54 };
    const effect = { kind: "mine" as const, target, block: "minecraft:stone", tool: "minecraft:wooden_pickaxe" };
    const receipt = { effect_id: effectId, target, block: effect.block, tool: effect.tool,
      wear: 1, drops: 1, revision: 4, state_hash: `sha256:${"a".repeat(64)}`, observedAtMs: at.getTime() };
    expect(residentMiningEvidence(receipt, effectId, effect, at)).toBe(
      `native:mine:minecraft:stone:-10:33:54:1:1:4:${receipt.state_hash}`);
    for (const change of [
      { effect_id: "22222222-2222-4222-8222-222222222222" },
      { target: { ...target, z: 55 } }, { block: "minecraft:dirt" }, { tool: null },
      { observedAtMs: at.getTime() - 2_001 }, { observedAtMs: at.getTime() + 1 }, { wear: -1 },
    ]) expect(residentMiningEvidence({ ...receipt, ...change }, effectId, effect, at)).toBeNull();
  });
  it("shows only a fresh local owner distance without reading the hosted source", async () => {
    const f = fixture();
    let now = f.now;
    const readSource = vi.fn(async () => f.current());
    const preparation = new CompanionResidentActorPreparation(f.session, f.review,
      f.store, readSource, () => now);
    const ticket = await preparation.prepare();
    const claim = await preparation.claim(ticket.claimCode, f.native());
    await preparation.publish(claim.statusCredential, f.report());
    expect(preparation.inspectLocalDistance()).toBeNull();
    const { current } = await preparation.readCurrent();
    f.session.resumeReviewed(f.review, f.store, current, new Date(now));
    readSource.mockClear();
    expect(preparation.inspectLocalDistance()).toBe(4.2);
    now += 2_001;
    expect(preparation.inspectLocalDistance()).toBeNull();
    expect(readSource).not.toHaveBeenCalled();
  });

  it("prepares and reads an actor backed by a reviewed local command target", async () => {
    const f = fixture(true, true);
    const prepared = await f.preparation.prepare();
    const claimed = await f.preparation.claim(prepared.claimCode, f.native());
    await f.preparation.publish(claimed.statusCredential, f.report());
    await expect(f.preparation.readCurrent()).resolves.toMatchObject({
      current: { authorityCurrent: true, capabilities: ["command_build"] },
    });
  });

  it("prepares the reviewed player on a replacement source while retaining legacy scope", async () => {
    const stable = fixture(true);
    stable.rotateSource();
    const prepared = await stable.preparation.prepare();
    const claimed = await stable.preparation.claim(prepared.claimCode, stable.native());
    expect(claimed.scope.source_id).toBe("source:other");
    expect(claimed.scope.owner_player_ref).toBe(stable.review.scope.owner_player_ref);
    await stable.preparation.publish(claimed.statusCredential, stable.report());
    expect(stable.preparation.readOwnerForSource(stable.current())).toEqual({
      ownerUuid: stable.native().owner_uuid, sourceId: "source:other",
    });
    stable.rotateEpoch();
    expect(() => stable.preparation.readOwnerForSource(stable.current()))
      .toThrow("resident_actor_not_current");
    const legacy = fixture();
    legacy.rotateSource();
    const old = await legacy.preparation.prepare();
    await expect(legacy.preparation.claim(old.claimCode, legacy.native())).rejects.toThrow();
    const wrongPlayer = fixture(true);
    const ticket = await wrongPlayer.preparation.prepare();
    await expect(wrongPlayer.preparation.claim(ticket.claimCode, { ...wrongPlayer.native(),
      owner_uuid: "33333333-3333-4333-8333-333333333333",
    })).rejects.toThrow();
  });

  it("stages the same source when its signed observation advances between reads", async () => {
    const f = fixture();
    let observedAt = f.now - 2;
    const preparation = new CompanionResidentActorPreparation(f.session,
      f.review, f.store, async () => ({ ...f.current(), observedAtMs: ++observedAt }), () => f.now);
    await expect(preparation.prepare()).resolves.toMatchObject({
      expiresAtMs: f.now + 120_000,
    });
  });

  it("acknowledges local reports without waiting on the hosted source or using older status", async () => {
    const p = await slowSourceFixture();
    await p.preparation.publish(p.claimed.statusCredential, p.f.report());
    expect(p.pending).toHaveLength(0);
    await expect(p.preparation.publish(p.claimed.statusCredential, {
      ...p.f.report(), observed_at_ms: p.f.now - 1,
      actor_position: { x: 7, y: 64, z: 8 },
    })).resolves.toBeUndefined();
    p.stopDelaying();
    expect(await p.preparation.readPositions()).toMatchObject({
      actor: { x: 8, y: 64, z: 8 }, observedAtMs: p.f.now,
    });
  });

  it("holds effects across a delayed heartbeat and accepts a later fresh sample on the same claim", async () => {
    const f = fixture();
    let now = f.now;
    const preparation = new CompanionResidentActorPreparation(f.session, f.review, f.store,
      async () => f.current(), () => now);
    const ticket = await preparation.prepare();
    const { statusCredential } = await preparation.claim(ticket.claimCode, f.native());
    const original = f.report();
    await preparation.publish(statusCredential, original);
    await expect(preparation.readCurrent()).resolves.toMatchObject({ actorUuid: original.actor_uuid });

    now += 2_001;
    const delayed = { ...original, actor_position: { x: 18, y: 64, z: 8 } };
    await expect(preparation.publish("wrong-credential", delayed))
      .rejects.toThrow("resident_actor_status_denied");
    await expect(preparation.publish(statusCredential, {
      ...delayed, actor_uuid: "33333333-3333-4333-8333-333333333333",
    })).rejects.toThrow("resident_actor_status_denied");
    await expect(preparation.publish(statusCredential, delayed)).resolves.toBeUndefined();
    await expect(preparation.readCurrent()).rejects.toThrow("resident_actor_heartbeat_stale");
    expect(() => preparation.readOwnerForSource(f.current()))
      .toThrow("resident_actor_heartbeat_stale");
    expect(() => preparation.readMovementForSource({
      ...f.current(), sourceAdmissionRef: "admission:replaced",
    })).toThrow("resident_actor_not_current");

    await preparation.publish(statusCredential, { ...original, observed_at_ms: now });
    await expect(preparation.readPositions()).resolves.toMatchObject({
      actor: original.actor_position, observedAtMs: now,
    });
  });

  it("accepts small local clock skew without exposing a future heartbeat", async () => {
    const f = fixture();
    const ticket = await f.preparation.prepare();
    const { statusCredential } = await f.preparation.claim(ticket.claimCode, f.native());
    await f.preparation.publish(statusCredential, { ...f.report(), observed_at_ms: f.now + 4 });
    await expect(f.preparation.readPositions()).resolves.toMatchObject({
      actor: f.report().actor_position, observedAtMs: f.now,
    });
  });

  it("holds every observation during a clock correction and recovers the same actor", async () => {
    const f = fixture();
    const ticket = await f.preparation.prepare();
    const { statusCredential } = await f.preparation.claim(ticket.claimCode, f.native());
    const original = f.report();
    await f.preparation.publish(statusCredential, original);
    const early = { ...original, observed_at_ms: f.now + 1_236,
      actor_position: { x: 18, y: 64, z: 8 } };
    await expect(f.preparation.publish("wrong-credential", early))
      .rejects.toThrow("resident_actor_status_denied");
    await expect(f.preparation.publish(statusCredential, {
      ...early, actor_uuid: "33333333-3333-4333-8333-333333333333",
    })).rejects.toThrow("resident_actor_status_denied");
    await expect(f.preparation.readCurrent()).resolves.toMatchObject({ actorUuid: original.actor_uuid });

    await expect(f.preparation.publish(statusCredential, early)).resolves.toBe("clock_pending");
    await expect(f.preparation.readCurrent()).rejects.toThrow("resident_actor_heartbeat_stale");
    expect(() => f.preparation.readOwnerForSource(f.current())).toThrow("resident_actor_heartbeat_stale");
    expect(() => f.preparation.readMovementForSource(f.current())).toThrow("resident_actor_heartbeat_stale");
    await expect(f.preparation.publish(statusCredential, {
      ...original, observed_at_ms: f.now - 1,
    })).resolves.toBe("clock_pending");
    await expect(f.preparation.readCurrent()).rejects.toThrow("resident_actor_heartbeat_stale");

    await expect(f.preparation.publish(statusCredential, original)).resolves.toBeUndefined();
    await expect(f.preparation.readPositions()).resolves.toMatchObject({
      actor: original.actor_position, observedAtMs: f.now,
    });
    await expect(f.preparation.publish(statusCredential, { ...early, active: false })).resolves.toBeUndefined();
    expect(f.session.inspect().status).toBe("stopped");
  });

  it("pins the first accepted actor across concurrent initial status reports", async () => {
    const p = await slowSourceFixture();
    const first = p.preparation.publish(p.claimed.statusCredential, p.f.report());
    const other = p.preparation.publish(p.claimed.statusCredential, {
      ...p.f.report(), actor_uuid: "33333333-3333-4333-8333-333333333333",
    });
    await first;
    await expect(other).rejects.toThrow("resident_actor_status_denied");
    p.stopDelaying();
    expect(await p.preparation.readCurrent()).toMatchObject({
      actorUuid: p.f.report().actor_uuid,
    });
  });

  it("rejects telemetry and actor admission after owner review is revoked", async () => {
    const p = await slowSourceFixture();
    await p.preparation.publish(p.claimed.statusCredential, p.f.report());
    const identity = p.f.review.identity;
    p.f.store.revokeOwner({ requestId: p.f.review.requestId, owner: {
      profileRef: identity.profileRef, accountSessionId: identity.accountSessionId,
      deviceRef: identity.deviceRef, executableSha256: identity.executableSha256,
      packageSha256: identity.packageSha256,
    } });
    await expect(p.preparation.publish(p.claimed.statusCredential, p.f.report()))
      .rejects.toThrow();
    p.stopDelaying();
    await expect(p.preparation.readCurrent()).rejects.toThrow();
  });

  it("claims once, then exposes only a fresh exact actor", async () => {
    const f = fixture();
    const ticket = await f.preparation.prepare();
    await expect(f.preparation.claim("wrong-code", f.native())).rejects.toThrow(
      "resident_actor_claim_unavailable");
    const claimed = await f.preparation.claim(ticket.claimCode, f.native());
    expect(claimed.scope).toMatchObject({ world_name: "fixture world",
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
    f.session.resumeReviewed(f.review, f.store, f.world().facts, new Date(f.now));
    const runningEffect = f.session.effectSignal();
    expect(runningEffect.aborted).toBe(false);
    await f.preparation.publish(claimed.statusCredential, f.report(false));
    expect(runningEffect.aborted).toBe(true);
    expect(f.session.inspect()).toMatchObject({ status: "stopped", hold_reason: "owner_stop" });
    await expect(f.preparation.publish(claimed.statusCredential, f.report())).rejects.toThrow(
      "resident_actor_status_denied");
    await expect(f.preparation.readCurrent()).rejects.toThrow(
      "resident_actor_not_current");
    await expect(f.preparation.readPositions()).rejects.toThrow(
      "resident_actor_position_unavailable");
    await expect(f.preparation.readInventory()).rejects.toThrow(
      "resident_actor_inventory_unavailable");
  });

  it("requires the same retained actor and fresh status after desktop restart", async () => {
    const f = fixture(true);
    const first = await f.preparation.prepare();
    const claim = await f.preparation.claim(first.claimCode, f.native());
    const revision = f.session.inspect().revision;
    await f.preparation.publish(claim.statusCredential, f.report());
    expect(f.session.inspect()).toMatchObject({ native_actor_uuid: f.report().actor_uuid, revision });
    f.session.resumeReviewed(f.review, f.store, f.world().facts, new Date(f.now));
    f.session.startTask({ id: "task:checkpoint", profile: "movement",
      objective: "Follow the owner" }, new Date(f.now));
    const saved = CompanionResidentSession.reopen(f.directory);
    expect(saved.inspect()).toMatchObject({ status: "paused",
      hold_reason: "restart_revalidation_required", native_actor_uuid: f.report().actor_uuid,
      active_task: { id: "task:checkpoint", generation: 1 } });
    expect(saved.effectSignal().aborted).toBe(true);
    const restart = () => new CompanionResidentActorPreparation(saved, f.review,
      f.store, async () => f.current(), () => f.now);
    const retainedPosition = { x: 0, y: 64, z: 0 };
    for (const native of [{ ...f.native(), spawn: retainedPosition }, { ...f.native(),
      spawn: retainedPosition,
      retained_actor_uuid: "33333333-3333-4333-8333-333333333333" }]) {
      const rejected = restart();
      const ticket = await rejected.prepare();
      await expect(rejected.claim(ticket.claimCode, native)).rejects.toThrow(
        "resident_actor_claim_unavailable");
    }
    const recovered = restart();
    const ticket = await recovered.prepare();
    expect(ticket.recoveryActorId).toBe(f.report().actor_uuid);
    const reattached = await recovered.claim(ticket.claimCode, { ...f.native(),
      spawn: retainedPosition,
      retained_actor_uuid: f.report().actor_uuid });
    expect(reattached.scope).toMatchObject({ recovery_actor_uuid: f.report().actor_uuid,
      spawn: retainedPosition });
    await expect(recovered.readCurrent()).rejects.toThrow("resident_actor_not_current");
    await expect(recovered.publish(reattached.statusCredential, { ...f.report(),
      actor_uuid: "33333333-3333-4333-8333-333333333333" })).rejects.toThrow(
      "resident_actor_status_denied");
    await recovered.publish(reattached.statusCredential, { ...f.report(),
      actor_position: retainedPosition,
      actor_inventory: { "minecraft:cobblestone": 5 } });
    expect(await recovered.readInventory()).toMatchObject({
      counts: { "minecraft:cobblestone": 5 },
    });
    expect(saved.inspect().status).toBe("paused");
  });

  it("identifies the same stopped actor in the claim for a new owner-approved session", async () => {
    const f = fixture(true);
    const actorUuid = f.report().actor_uuid;
    f.session.recordNativeActor(actorUuid, new Date(f.now));
    f.session.stop();
    const stopped = f.session.inspect();
    const review = f.approve("c8892a5b-4738-4902-a9ff-40081606123f", {
      ...f.review.scope,
      stopped_actor: { actor_uuid: actorUuid, prior_review_ref: stopped.owner_review_ref },
    });
    const session = CompanionResidentSession.createReviewed(path.join(f.directory, "reattach"),
      review, f.store, new Date(f.now), stopped);
    let now = f.now;
    const preparation = new CompanionResidentActorPreparation(session, review,
      f.store, async () => ({ ...f.current(), observedAtMs: now, expiresAtMs: now + 120_000 }),
      () => now);

    const first = await preparation.prepare();
    expect(first.recoveryActorId).toBe(actorUuid);
    now = first.expiresAtMs;
    const replacement = await preparation.prepare(first.expiresAtMs);
    expect(replacement.recoveryActorId).toBe(actorUuid);
    const report = { ...f.native(), retained_actor_uuid: actorUuid };
    await expect(preparation.claim(first.claimCode, report))
      .rejects.toThrow("resident_actor_claim_unavailable");
    const claim = await preparation.claim(replacement.claimCode, report);
    expect(claim.scope).toMatchObject({
      recovery_actor_uuid: actorUuid, reuse_stopped_actor: true,
    });
    expect(session.inspect()).toMatchObject({ status: "paused", native_actor_uuid: actorUuid });
    now = replacement.expiresAtMs;
    expect(preparation.canReplaceExpiredUnclaimed(replacement.expiresAtMs)).toBe(false);
  });

  it("replaces both loopback credentials after an authenticated bridge disappears", async () => {
    const f = fixture(true);
    let clock = f.now;
    const runtime = await startReviewedDesktopCompanionResidentNativeRuntime({
      session: f.session, review: f.review, setupStore: f.store,
      readCurrentSource: async () => f.current(),
      createMailbox: async ({ scope, bridgeCredential }) =>
        new CompanionResidentNativeMailbox(f.session, f.review, f.store,
          scope, bridgeCredential, async () => f.world().facts, () => clock),
      stopNativeBeforeClose: async () => undefined,
    });
    const base = `http://127.0.0.1:${runtime.port}/api/desktop/companion-resident`;
    const post = (route: string, body: unknown, credential?: string) => fetch(base + route, {
      method: "POST", headers: { "Content-Type": "application/json",
        ...(credential ? { Authorization: `Bearer ${credential}` } : {}) },
      body: JSON.stringify(body),
    });
    const claimActor = async (code: string, native: unknown) => {
      const response = await post("/actor/claim", { claim_code: code, native });
      expect(response.status).toBe(200);
      return (await response.json()).status_credential as string;
    };
    const connect = async () => {
      const ticket = await runtime.handoff.prepare();
      const response = await post("/claim", { claim_code: ticket.claimCode });
      expect(response.status).toBe(200);
      const { bridge_credential: credential } = await response.json();
      const subject = { session_id: ticket.scope.session_id, review_id: ticket.scope.review_id,
        world_id: ticket.scope.world_id, actor_uuid: ticket.scope.actor_uuid };
      const poll = await post("/poll", subject, credential);
      expect(poll.status).toBe(200);
      expect(await poll.json()).toMatchObject({ mode: "hold", effect: null });
      return { ticket, subject, credential };
    };
    try {
      const first = await runtime.actorPreparation.prepare();
      const originalCredential = await claimActor(first.claimCode, f.native());
      expect((await post("/actor/status", f.report(), originalCredential)).status).toBe(200);
      const original = await connect();
      f.session.resumeReviewed(f.review, f.store, f.world().facts, new Date(f.now));
      f.session.startTask({ id: "task:wall", profile: "construction",
        objective: "Continue the wall" }, new Date(f.now));
      f.session.pause("restart_revalidation_required");
      expect(runtime.resetDisconnectedTransport()).toBe(false);
      clock += 30_000;
      expect(runtime.resetDisconnectedTransport()).toBe(true);
      expect(runtime.resetDisconnectedTransport()).toBe(false);
      expect((await post("/poll", original.subject, original.credential)).status).toBe(403);
      expect((await post("/actor/status", f.report(), originalCredential)).status).toBe(403);

      const retained = await runtime.actorPreparation.prepare();
      expect(retained.recoveryActorId).toBe(original.subject.actor_uuid);
      expect((await post("/actor/claim", { claim_code: first.claimCode, native: f.native() })).status).toBe(409);
      const reattached = await claimActor(retained.claimCode, { ...f.native(),
        retained_actor_uuid: retained.recoveryActorId });
      const report = { ...f.report(), actor_inventory: { "minecraft:cobblestone": 5 } };
      expect((await post("/actor/status", report, reattached)).status).toBe(200);
      expect((await post("/claim", { claim_code: original.ticket.claimCode })).status).toBe(409);
      const replacement = await connect();
      expect(replacement.subject).toEqual(original.subject);
      expect(replacement.credential).not.toBe(original.credential);
      expect(await runtime.actorPreparation.readInventory()).toMatchObject({
        counts: { "minecraft:cobblestone": 5 },
      });
      expect(f.session.inspect()).toMatchObject({ status: "paused", active_task: {
        id: "task:wall", status: "active", generation: 1,
      } });
    } finally { await runtime.close(); }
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

  it("holds an unsafe owner and revalidates the same prepared actor once safe", async () => {
    const f = fixture();
    const ticket = await f.preparation.prepare();
    const claimed = await f.preparation.claim(ticket.claimCode, f.native());
    await f.preparation.publish(claimed.statusCredential,
      { ...f.report(), owner_safe: false });
    await expect(f.preparation.readForInitialInstall()).rejects.toMatchObject({
      message: "resident_actor_not_current", reason: "owner_not_safe",
    });
    const held = f.session.inspect();
    expect(held).toMatchObject({
      status: "paused", active_task: null, native_actor_uuid: f.report().actor_uuid,
    });

    await f.preparation.publish(claimed.statusCredential, f.report());
    await expect(f.preparation.readForInitialInstall()).resolves.toMatchObject({
      actorUuid: held.native_actor_uuid, current: { playerSafe: true },
    });
    expect(f.session.inspect()).toMatchObject({
      status: "paused", active_task: null, revision: held.revision,
    });
  });

  it("rejects an adapter epoch change without a new actor preparation", async () => {
    const f = fixture();
    const ticket = await f.preparation.prepare();
    f.rotateEpoch();
    await expect(f.preparation.claim(ticket.claimCode, f.native()))
      .rejects.toThrow("resident_actor_claim_unavailable");
  });

  it("offers exactly one new claim after a verified source rejection", async () => {
    const f = fixture(true);
    const first = await f.preparation.prepare();
    f.rotateEpoch();
    await expect(f.preparation.claim(first.claimCode, f.native()))
      .rejects.toThrow("resident_actor_claim_unavailable");
    expect(f.preparation.inspectClaimRejection()).toEqual({
      code: "resident_actor_claim_source_rejected", canRestage: true });
    const retry = await f.preparation.prepare();
    expect(retry.claimCode).not.toBe(first.claimCode);
    await expect(f.preparation.claim(first.claimCode, f.native()))
      .rejects.toThrow("resident_actor_claim_unavailable");
    f.loseSource();
    await expect(f.preparation.claim(retry.claimCode, f.native()))
      .rejects.toThrow("resident_actor_claim_unavailable");
    expect(f.preparation.inspectClaimRejection()).toEqual({
      code: "resident_actor_claim_source_rejected", canRestage: false });
    await expect(f.preparation.prepare()).rejects.toThrow("resident_actor_prepare_unavailable");
  });

  it("keeps an expired unclaimed ticket invalid through replacement failure and clock correction", async () => {
    const f = fixture(true);
    let now = f.now;
    let unavailable = false;
    const preparation = new CompanionResidentActorPreparation(f.session,
      f.review, f.store, async () => {
        if (unavailable) throw new Error("resident_source_epoch_not_current");
        return { ...f.current(), observedAtMs: now, expiresAtMs: now + 120_000 };
      }, () => now);
    const first = await preparation.prepare();
    expect(preparation.canReplaceExpiredUnclaimed(first.expiresAtMs)).toBe(false);
    await expect(preparation.prepare(first.expiresAtMs)).rejects.toThrow("resident_actor_prepare_unavailable");
    now = first.expiresAtMs;
    expect(preparation.canReplaceExpiredUnclaimed(first.expiresAtMs - 1)).toBe(false);
    expect(preparation.canReplaceExpiredUnclaimed(first.expiresAtMs)).toBe(true);

    unavailable = true;
    await expect(preparation.prepare(first.expiresAtMs)).rejects.toThrow("resident_source_epoch_not_current");
    now -= 1_236;
    await expect(preparation.claim(first.claimCode, f.native())).rejects.toThrow("resident_actor_claim_unavailable");
    unavailable = false;
    const replacement = await preparation.prepare(first.expiresAtMs);
    expect(replacement.claimCode).not.toBe(first.claimCode);
    await expect(preparation.claim(first.claimCode, f.native())).rejects.toThrow("resident_actor_claim_unavailable");
    await expect(preparation.claim(replacement.claimCode, f.native())).resolves.toHaveProperty("statusCredential");
    now = replacement.expiresAtMs;
    expect(preparation.canReplaceExpiredUnclaimed(replacement.expiresAtMs)).toBe(false);
  });

  it("replaces a rejected claim once when the hosted observation is stale", async () => {
    const f = fixture(true);
    let stale = false;
    const preparation = new CompanionResidentActorPreparation(f.session, f.review,
      f.store, async () => {
        if (stale) throw new Error("companion_source_observation_stale");
        return f.current();
      }, () => f.now);
    const initial = await preparation.prepare();
    stale = true;
    await expect(preparation.claim(initial.claimCode, f.native()))
      .rejects.toThrow("companion_source_observation_stale");
    expect(preparation.inspectClaimRejection()).toEqual({
      code: "resident_actor_claim_source_rejected", canRestage: true,
    });

    stale = false;
    const recovery = await preparation.prepare();
    await expect(preparation.claim(initial.claimCode, f.native()))
      .rejects.toThrow("resident_actor_claim_unavailable");
    await expect(preparation.claim(recovery.claimCode, f.native())).resolves.toMatchObject({
      scope: { source_id: f.current().sourceId },
      statusCredential: expect.stringMatching(/^helix_companion_resident_actor_/u),
    });
    await expect(preparation.prepare()).rejects.toThrow("resident_actor_prepare_unavailable");
  });

  it("never replaces a claim with an uncertain delivery or a different player", async () => {
    const lostReply = fixture(true);
    const ticket = await lostReply.preparation.prepare();
    await lostReply.preparation.claim(ticket.claimCode, lostReply.native());
    expect(lostReply.preparation.inspectClaimRejection()).toBeNull();
    await expect(lostReply.preparation.prepare()).rejects.toThrow("resident_actor_prepare_unavailable");

    const mismatch = fixture(true);
    const other = await mismatch.preparation.prepare();
    await expect(mismatch.preparation.claim(other.claimCode, { ...mismatch.native(),
      owner_uuid: "22222222-2222-4222-8222-222222222222" }))
      .rejects.toThrow("resident_actor_claim_unavailable");
    expect(mismatch.preparation.inspectClaimRejection()).toEqual({
      code: "resident_actor_claim_identity_rejected", canRestage: false });
  });

  it("rejects source rotation during the current actor read", async () => {
    const f = fixture();
    let reads = 0;
    const guarded = new CompanionResidentActorPreparation(f.session,
      f.review, f.store, async () => {
        const source = f.current();
        if (++reads === 4) f.rotateEpoch();
        return source;
      }, () => f.now);
    const ticket = await guarded.prepare();
    const claimed = await guarded.claim(ticket.claimCode, f.native());
    await guarded.publish(claimed.statusCredential, f.report());
    await expect(guarded.readCurrent()).rejects.toThrow(
      "resident_actor_not_current");
  });

  it("revalidates one held actor after its exact source is readmitted", async () => {
    const f = fixture(true);
    const ticket = await f.preparation.prepare();
    const claimed = await f.preparation.claim(ticket.claimCode, f.native());
    await f.preparation.publish(claimed.statusCredential, f.report());
    const prior = f.current();
    f.rotateEpoch();
    await expect(f.preparation.readCurrent()).rejects.toThrow("resident_actor_not_current");
    await expect(f.preparation.readForInitialInstall()).resolves.toMatchObject({
      actorUuid: f.report().actor_uuid, sourceId: prior.sourceId,
      current: { playerSafe: true, worldLoaded: true },
    });
    expect(() => f.preparation.readMovementForSource(prior))
      .toThrow("resident_actor_not_current");
    await expect(f.preparation.readCurrent()).resolves.toMatchObject({
      actorUuid: f.report().actor_uuid,
    });
    expect(f.session.inspect()).toMatchObject({
      status: "paused", task_generation: 0, active_task: null,
    });
  });

  it.each(["rotateSource", "rotateBinding"] as const)(
    "cannot use initial readmission to change the source identity (%s)", async change => {
      const f = fixture(true);
      const ticket = await f.preparation.prepare();
      const claimed = await f.preparation.claim(ticket.claimCode, f.native());
      await f.preparation.publish(claimed.statusCredential, f.report());
      f[change]();
      await expect(f.preparation.readForInitialInstall()).rejects.toThrow("resident_actor_not_current");
      expect(f.session.inspect().native_actor_uuid).toBe(f.report().actor_uuid);
    });

  it("does not renew a command-enabled actor through the Survival install path", async () => {
    const f = fixture(true, true);
    const ticket = await f.preparation.prepare();
    const claimed = await f.preparation.claim(ticket.claimCode, f.native());
    await f.preparation.publish(claimed.statusCredential, f.report());
    f.rotateEpoch();
    await expect(f.preparation.readForInitialInstall()).rejects.toThrow("resident_actor_not_current");
  });

  it("rejects another admission change while confirming the replacement", async () => {
    const p = await slowSourceFixture();
    await p.preparation.publish(p.claimed.statusCredential, p.f.report());
    const reading = p.preparation.readForInitialInstall();
    p.f.rotateEpoch();
    const renewed = p.f.current();
    p.finish();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(p.pending).toHaveLength(1);
    p.pending.shift()!({ ...renewed, sourceAdmissionRef: "admission:changed-again" });
    await expect(reading).rejects.toMatchObject({
      message: "resident_actor_not_current", reason: "source_changed_during_revalidation",
    });
    p.stopDelaying();
    await expect(p.preparation.readCurrent()).rejects.toThrow("resident_actor_not_current");
  });

  it("cannot renew the source after the owner pauses or stops preparation", async () => {
    const p = await slowSourceFixture();
    await p.preparation.publish(p.claimed.statusCredential, p.f.report());
    p.f.rotateEpoch();
    const reading = p.preparation.readForInitialInstall();
    p.finish();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(p.pending).toHaveLength(1);
    p.f.session.pause("owner_pause");
    p.finish();
    await expect(reading).rejects.toThrow("resident_actor_not_current");
    p.stopDelaying();
    p.f.session.stop();
    await expect(p.preparation.readForInitialInstall()).rejects.toThrow("resident_actor_not_current");
  });

  it("does not expose a live actor when Stop wins the source read", async () => {
    const f = fixture();
    let reads = 0;
    const guarded = new CompanionResidentActorPreparation(f.session,
      f.review, f.store, async () => {
        const source = f.current();
        if (++reads === 4) f.session.stop();
        return source;
      }, () => f.now);
    const ticket = await guarded.prepare();
    const claimed = await guarded.claim(ticket.claimCode, f.native());
    await guarded.publish(claimed.statusCredential, f.report());
    await expect(guarded.readCurrent()).rejects.toThrow(
      "resident_actor_not_current");
  });

  it("uses the latest position when a heartbeat arrives during hosted validation", async () => {
    const p = await slowSourceFixture();
    await p.preparation.publish(p.claimed.statusCredential, p.f.report());
    const positions = p.preparation.readPositions();
    expect(p.pending).toHaveLength(1);
    await p.preparation.publish(p.claimed.statusCredential, {
      ...p.f.report(), actor_position: { x: 9, y: 64, z: 8 },
    });
    p.stopDelaying();
    p.finish();
    await expect(positions).resolves.toMatchObject({
      actor: { x: 9, y: 64, z: 8 },
    });
  });

  it("joins a fresh actor to the final authenticated source without another hosted read", async () => {
    const p = await slowSourceFixture();
    const current = p.f.current();
    await p.preparation.publish(p.claimed.statusCredential, p.f.report());
    expect(p.preparation.readMovementForSource(current)).toMatchObject({
      facts: { sessionId: p.f.session.inspect().session_id, playerSafe: true },
      positions: { actor: p.f.report().actor_position,
        owner: p.f.report().owner_position, observedAtMs: p.f.now },
    });
    expect(p.pending).toHaveLength(0);
    expect(() => p.preparation.readMovementForSource({
      ...current, observedAtMs: p.f.now - 15_001,
    })).toThrow("resident_actor_not_current");
    expect(() => p.preparation.readMovementForSource({
      ...current, sourceAdmissionRef: "admission:replaced",
    })).toThrow("resident_actor_not_current");
  });
});
