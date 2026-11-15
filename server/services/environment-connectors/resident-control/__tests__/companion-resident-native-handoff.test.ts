import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SetupContractStore } from
  "../../../local-supervisor/setup-contract-store";
import { CompanionResidentNativeHandoff } from
  "../companion-resident-native-handoff";
import { CompanionResidentSession } from "../companion-resident-session";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0))
  rmSync(directory, { recursive: true, force: true }); });

function fixture(commandBuild = false) {
  const now = Date.now();
  const directory = mkdtempSync(path.join(tmpdir(), "resident-claim-"));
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
  const scope: ConstructorParameters<typeof CompanionResidentNativeHandoff>[1]["scope"] = {
    branch: "companion_resident_session",
    hosted_room_ref: "shared_realtime_room:79989989-5afb-4d92-9b27-01eb217992ac",
    local_room_ref: "shared_realtime_room:3577b91c-ee9a-44cd-a363-f58ad3b87dac",
    environment_binding_ref: "environment:resident", world_ref: "world:resident",
    companion_ref: "companion:resident", incarnation_ref: "incarnation:resident",
    owner_player_ref: "player:resident",
    capabilities: commandBuild ? ["follow", "command_build"]
      : ["follow", "native_place"],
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
  const current = () => ({ sessionId: session.inspect().session_id,
    worldId: "world:resident", companionId: "companion:resident",
    incarnationId: "incarnation:resident",
    ownerReviewRef: session.inspect().owner_review_ref,
    hostedRoomRef: scope.hosted_room_ref, localRoomRef: scope.local_room_ref,
    environmentBindingRef: "environment:resident", sourceCurrent: true,
    ownerPlayerRef: "player:resident", capabilities: [...scope.capabilities],
    authorityCurrent: true, worldLoaded: true, playerSafe: true,
    manualOverrideInactive: true });
  let actorUuid = "22222222-2222-4222-8222-222222222222";
  let sourceId = "source:resident";
  let sourceCurrent = true;
  const readCurrent = async () => ({ worldName: "reee hamtar",
    dimensionId: "minecraft:the_nether",
    ownerUuid: "11111111-1111-4111-8111-111111111111",
    sourceId,
    actorUuid, current: { ...current(), sourceCurrent } });
  const handoff = new CompanionResidentNativeHandoff(session, review,
    store, readCurrent, () => now);
  return { session, handoff, review, store, readCurrent, now,
    changeActor: () => { actorUuid = "33333333-3333-4333-8333-333333333333"; },
    changeSource: () => { sourceId = "source:replacement"; },
    loseSource: () => { sourceCurrent = false; } };
}

describe("resident native one-use handoff", () => {
  it("binds the exact reviewed actor and consumes a successful claim", async () => {
    const f = fixture();
    const ticket = await f.handoff.prepare();
    expect(ticket.scope).toMatchObject({ world_name: "reee hamtar",
      dimension_id: "minecraft:the_nether", source_id: "source:resident",
      capabilities: ["follow", "native_place"] });
    expect(ticket.scope).not.toHaveProperty("environment_binding_ref");
    await expect(f.handoff.claim("wrong-code")).rejects.toThrow(
      "resident_handoff_unavailable");
    const claimed = await f.handoff.claim(ticket.claimCode);
    expect(claimed.scope).toEqual(ticket.scope);
    expect(claimed.bridgeCredential).toMatch(
      /^helix_companion_resident_bridge_/u);
    await expect(f.handoff.claim(ticket.claimCode)).rejects.toThrow(
      "resident_handoff_unavailable");
    await expect(f.handoff.prepare()).rejects.toThrow(
      "resident_handoff_consumed");
  });

  it("burns a claim after Stop or a changed actor", async () => {
    const stopped = fixture();
    const stopTicket = await stopped.handoff.prepare();
    stopped.session.stop();
    await expect(stopped.handoff.claim(stopTicket.claimCode)).rejects.toThrow(
      "resident_handoff_unavailable");
    const changed = fixture();
    const ticket = await changed.handoff.prepare();
    changed.changeActor();
    await expect(changed.handoff.claim(ticket.claimCode)).rejects.toThrow(
      "resident_handoff_unavailable");
    await expect(changed.handoff.claim(ticket.claimCode)).rejects.toThrow(
      "resident_handoff_unavailable");
  });

  it("does not prepare a ticket after protected source loss", async () => {
    const f = fixture();
    f.loseSource();
    await expect(f.handoff.prepare()).rejects.toThrow(
      "resident_handoff_facts_changed");
  });

  it("burns a claim when the verified Fabric source changes", async () => {
    const f = fixture();
    const ticket = await f.handoff.prepare();
    f.changeSource();
    await expect(f.handoff.claim(ticket.claimCode)).rejects.toThrow(
      "resident_handoff_unavailable");
    await expect(f.handoff.claim(ticket.claimCode)).rejects.toThrow(
      "resident_handoff_unavailable");
  });

  it("keeps the Fabric source distinct in a command-build claim", async () => {
    const f = fixture(true);
    const ticket = await f.handoff.prepare();
    expect(ticket.scope).toMatchObject({ source_id: "source:resident",
      capabilities: ["follow", "command_build"] });
    expect(ticket.scope).not.toHaveProperty("environment_binding_ref");
    expect(f.session.inspect().environment_binding_ref)
      .toBe("environment:resident");
    await expect(f.handoff.claim(ticket.claimCode)).resolves.toMatchObject({
      scope: { source_id: "source:resident" } });
  });

  it("rejects a claim cancelled during its protected world read", async () => {
    const f = fixture();
    let reads = 0;
    let finish!: (value: Awaited<ReturnType<typeof f.readCurrent>>) => void;
    const delayed = new CompanionResidentNativeHandoff(f.session, f.review,
      f.store, async () => {
        if (++reads < 3) return f.readCurrent();
        return new Promise(resolve => { finish = resolve; });
      }, () => f.now);
    const ticket = await delayed.prepare();
    const claim = delayed.claim(ticket.claimCode);
    delayed.cancel();
    finish(await f.readCurrent());
    await expect(claim).rejects.toThrow("resident_handoff_unavailable");
  });
});
