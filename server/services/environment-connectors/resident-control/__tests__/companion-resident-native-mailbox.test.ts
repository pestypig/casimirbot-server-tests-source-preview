import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SetupContractStore } from
  "../../../local-supervisor/setup-contract-store";
import { CompanionResidentNativeMailbox } from
  "../companion-resident-native-mailbox";
import { CompanionResidentSession } from "../companion-resident-session";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0))
  rmSync(directory, { recursive: true, force: true });
  vi.useRealTimers(); });

function fixture(commandBuild = false) {
  const now = Date.now();
  const directory = mkdtempSync(path.join(tmpdir(), "resident-mailbox-"));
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
  const scope: ConstructorParameters<typeof CompanionResidentNativeMailbox>[1]["scope"] = {
    branch: "companion_resident_session",
    hosted_room_ref: "shared_realtime_room:79989989-5afb-4d92-9b27-01eb217992ac",
    local_room_ref: "shared_realtime_room:3577b91c-ee9a-44cd-a363-f58ad3b87dac",
    environment_binding_ref: "environment:resident",
    world_ref: "world:resident", companion_ref: "companion:resident",
    incarnation_ref: "incarnation:resident",
    owner_player_ref: "player:resident",
    capabilities: commandBuild ? ["follow", "command_build"]
      : ["follow", "native_place"],
    protected_box: { min: { x: -2, y: 63, z: -2 },
      max: { x: 2, y: 68, z: 2 } },
    duration_seconds: 3_600 as const, player_control_enabled: false as const,
    force_load_enabled: false as const };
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
  const current = () => ({ sessionId: session.inspect().session_id,
    worldId: scope.world_ref, companionId: scope.companion_ref,
    incarnationId: scope.incarnation_ref,
    ownerReviewRef: session.inspect().owner_review_ref,
    hostedRoomRef: scope.hosted_room_ref,
    localRoomRef: scope.local_room_ref,
    environmentBindingRef: scope.environment_binding_ref,
    sourceCurrent: true, ownerPlayerRef: scope.owner_player_ref,
    capabilities: [...scope.capabilities], authorityCurrent: true,
    worldLoaded: true, playerSafe: true,
    manualOverrideInactive: true });
  session.resumeReviewed(review, store, current(), new Date(now));
  session.startTask({ id: "task:first", objective: commandBuild
    ? "Build nearby" : "Follow the owner",
    profile: commandBuild ? "construction" : "movement" }, new Date(now));
  const credential = `helix_companion_resident_bridge_${"A".repeat(43)}`;
  const claimScope = {
    session_id: session.inspect().session_id,
    review_id: session.inspect().owner_review_ref,
    world_id: scope.world_ref, world_name: "reee hamtar",
    dimension_id: "minecraft:overworld",
    companion_id: scope.companion_ref,
    incarnation_id: scope.incarnation_ref,
    owner_uuid: "11111111-1111-4111-8111-111111111111",
    actor_uuid: "22222222-2222-4222-8222-222222222222",
    hosted_room_ref: scope.hosted_room_ref,
    local_room_ref: scope.local_room_ref,
    source_id: "source:resident",
    owner_player_ref: scope.owner_player_ref,
    protected_box: scope.protected_box,
    capabilities: [...scope.capabilities],
    expires_at: session.inspect().expires_at };
  let sourceCurrent = true;
  let readStarted: (() => void) | null = null;
  let releaseRead: (() => void) | null = null;
  const readLive = async () => {
    readStarted?.();
    if (releaseRead) await new Promise<void>(resolve => {
      const release = releaseRead;
      releaseRead = () => { release?.(); resolve(); };
    });
    return { ...current(), sourceCurrent };
  };
  const mailbox = new CompanionResidentNativeMailbox(session, review,
    store, claimScope, credential, readLive, () => now);
  const actor = { session_id: claimScope.session_id,
    review_id: claimScope.review_id, world_id: claimScope.world_id,
    actor_uuid: claimScope.actor_uuid };
  return { session, mailbox, credential, actor,
    loseSource: () => { sourceCurrent = false; },
    delayRead: () => {
      let started!: () => void;
      const start = new Promise<void>(resolve => { started = resolve; });
      readStarted = started;
      releaseRead = () => {};
      return { start, release: () => releaseRead?.() };
    } };
}

describe("resident native mailbox", () => {
  it.each([
    { kind: "expect_block", target: { x: 8, y: 64, z: 8 },
      block: "minecraft:stone" },
    { kind: "expect_fill", from: { x: 8, y: 64, z: 8 },
      to: { x: 9, y: 64, z: 9 }, block: "minecraft:stone" },
    { kind: "forget_block", target: { x: 8, y: 64, z: 8 } },
  ])("keeps $kind planning records out of the native queue", async effect => {
    const f = fixture(true);
    expect(() => f.mailbox.enqueue("effect:plan", effect,
      f.session.effectSignal())).toThrow("resident_mailbox_effect_not_native");
    expect(await f.mailbox.poll(f.credential, f.actor)).toEqual({
      mode: "hold", lease_until_ms: null, effect: null,
    });
    const next = f.mailbox.enqueue("effect:follow-after-plan", { kind: "follow" },
      f.session.effectSignal());
    expect((await f.mailbox.poll(f.credential, f.actor)).effect).toEqual({
      effect_id: "effect:follow-after-plan", value: { kind: "follow" },
    });
    f.mailbox.settle(f.credential, { effect_id: "effect:follow-after-plan",
      outcome: "measured_success", evidence_ref: "evidence:follow-after-plan" });
    await expect(next).resolves.toMatchObject({ outcome: "measured_success" });
  });

  it("never delivers a generated completion signal as a native game action", () => {
    const f = fixture();
    expect(() => f.mailbox.enqueue("effect:complete",
      { kind: "complete" }, f.session.effectSignal()))
      .toThrow("resident_mailbox_effect_not_native");
  });

  it("never replaces a delivered effect whose settlement is missing", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const pending = f.mailbox.enqueue("effect:uncertain",
      { kind: "follow" }, f.session.effectSignal());
    const rejected = expect(pending).rejects.toThrow(
      "resident_mailbox_effect_outcome_uncertain");
    expect((await f.mailbox.poll(f.credential, f.actor)).mode).toBe("run");
    await vi.advanceTimersByTimeAsync(15_001);
    await rejected;
    expect(() => f.mailbox.enqueue("effect:replacement",
      { kind: "follow" }, f.session.effectSignal()))
      .toThrow("resident_mailbox_unavailable");
    f.mailbox.settle(f.credential, { effect_id: "effect:uncertain",
      outcome: "uncertain", evidence_ref: null });
  });

  it("delivers one reviewed effect and accepts only its measured receipt", async () => {
    const f = fixture();
    const result = f.mailbox.enqueue("effect:follow", { kind: "follow" },
      f.session.effectSignal());
    const delivery = await f.mailbox.poll(f.credential, f.actor);
    expect(delivery).toMatchObject({ mode: "run",
      effect: { effect_id: "effect:follow", value: { kind: "follow" } } });
    expect((await f.mailbox.poll(f.credential, f.actor)).effect).toBeNull();
    expect(() => f.mailbox.settle(f.credential, {
      effect_id: "effect:wrong", outcome: "measured_success",
      evidence_ref: "evidence:wrong" })).toThrow();
    f.mailbox.settle(f.credential, { effect_id: "effect:follow",
      outcome: "measured_success", evidence_ref: "evidence:follow" });
    await expect(result).resolves.toMatchObject({
      outcome: "measured_success" });
    expect(() => f.mailbox.settle(f.credential, {
      effect_id: "effect:follow", outcome: "measured_success",
      evidence_ref: "evidence:follow" })).toThrow();
  });

  it("holds on source loss and on Stop while a protected read is pending", async () => {
    const f = fixture();
    f.loseSource();
    expect((await f.mailbox.poll(f.credential, f.actor)).mode).toBe("hold");
    const g = fixture();
    const effect = g.mailbox.enqueue("effect:stay", { kind: "stay" },
      g.session.effectSignal());
    const delayed = g.delayRead();
    const poll = g.mailbox.poll(g.credential, g.actor);
    await delayed.start;
    g.session.stop();
    g.mailbox.stop();
    delayed.release();
    expect((await poll).mode).toBe("hold");
    await expect(effect).rejects.toThrow();
  });

  it("acknowledges a command lease only after a current native poll", async () => {
    const f = fixture(true);
    const lease = f.mailbox.beginCommandLease("effect:build",
      f.session.effectSignal());
    expect((await f.mailbox.poll(f.credential, f.actor))).toMatchObject({
      mode: "run", effect: { effect_id: "effect:build",
        value: { kind: "command_lease" } } });
    f.mailbox.settle(f.credential, { effect_id: "effect:build",
      outcome: "measured_success",
      evidence_ref: "native:command_lease:effect:build" });
    const release = await lease;
    expect((await f.mailbox.poll(f.credential, f.actor)).mode).toBe("command");
    release();
    expect((await f.mailbox.poll(f.credential, f.actor)).mode).toBe("hold");
    const stopped = f.mailbox.beginCommandLease("effect:late",
      f.session.effectSignal());
    f.session.stop();
    f.mailbox.stop();
    await expect(stopped).rejects.toThrow(
      "resident_command_lease_interrupted");
  });

  it("does not revive an unacknowledged command lease from a late receipt", async () => {
    vi.useFakeTimers();
    const f = fixture(true);
    const lease = f.mailbox.beginCommandLease("effect:late-command",
      f.session.effectSignal());
    const rejected = expect(lease).rejects.toThrow(
      "resident_command_lease_not_acknowledged");
    expect((await f.mailbox.poll(f.credential, f.actor)).mode).toBe("run");
    await vi.advanceTimersByTimeAsync(3_001);
    await rejected;
    expect(() => f.mailbox.settle(f.credential, {
      effect_id: "effect:late-command", outcome: "measured_success",
      evidence_ref: "native:command_lease:effect:late-command" }))
      .toThrow("resident_mailbox_settlement_unexpected");
    expect((await f.mailbox.poll(f.credential, f.actor)).mode).toBe("hold");
  });
});
