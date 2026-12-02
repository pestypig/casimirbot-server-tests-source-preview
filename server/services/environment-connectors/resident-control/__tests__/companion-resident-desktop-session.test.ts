import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanionResidentChestPlan } from "@shared/helix-setup-contract-intent";
import type { CompanionResidentProgramTransport } from "../companion-resident-responses";
import { buildCompanionResidentProviderRequest } from "@shared/helix-companion-resident-provider-request";
import { SetupContractStore } from
  "../../../local-supervisor/setup-contract-store";
import { NativeRoomConnectionError } from
  "../../../shared-live-room-control/native-room-connection";
import { CompanionResidentDesktopSession } from
  "../companion-resident-desktop-session";
import { CompanionResidentBuildPlan } from
  "../companion-resident-build-plan";
import { CompanionResidentEffectLedger } from "../companion-resident-effect-ledger";
import { helixCompanionResidentEffectSchema } from
  "../../../../../shared/helix-companion-resident-program";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0))
  rmSync(directory, { recursive: true, force: true }); });

const chestPlan: CompanionResidentChestPlan = {
  dimension_id: "minecraft:overworld", item: "minecraft:cobblestone", count: 5,
  source: { block: "minecraft:trapped_chest", anchor: { x: 113, y: 70, z: 107 },
    partner: { x: 114, y: 70, z: 107 }, approach: { x: 113, y: 70, z: 109 } },
  destination: { block: "minecraft:trapped_chest", anchor: { x: 115, y: 70, z: 107 },
    approach: { x: 115, y: 70, z: 109 } },
  source_before: 128, destination_before: 0,
};

function fixture(chest?: CompanionResidentChestPlan) {
  const directory = mkdtempSync(path.join(tmpdir(), "resident-desktop-"));
  directories.push(directory);
  const at = new Date();
  const store = new SetupContractStore(() => at.getTime());
  const identity = { profileRef: "profile:resident",
    accountSessionId: "account:resident",
    nativeSessionCreatedAt: at.toISOString(), deviceRef: "device:resident",
    executableSha256: "a".repeat(64), packageSha256: "b".repeat(64),
    mcpClientRef: "client:resident", continuationRef: "task:codex",
    supervisorClientSessionRef: "supervisor:resident",
    supervisorAccountSessionId: "supervisor-session:resident" };
  const scope = { branch: "companion_resident_session" as const,
    hosted_room_ref: "shared_realtime_room:79989989-5afb-4d92-9b27-01eb217992ac",
    local_room_ref: "shared_realtime_room:3577b91c-ee9a-44cd-a363-f58ad3b87dac",
    environment_binding_ref: "environment:resident", world_ref: "world:resident",
    companion_ref: "companion:resident", incarnation_ref: "incarnation:resident",
    owner_player_ref: "player:resident",
    capabilities: chest ? ["navigate", "chest_transfer"] as const
      : ["follow", "native_place", "command_build", "craft"] as const,
    ...(chest ? { chest_transfer: chest } : {}),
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
  let controller!: CompanionResidentDesktopSession;
  const facts = () => ({ sessionId: controller.session.inspect().session_id,
    worldId: "world:resident", companionId: "companion:resident",
    incarnationId: "incarnation:resident",
    ownerReviewRef: controller.session.inspect().owner_review_ref,
    hostedRoomRef: scope.hosted_room_ref, localRoomRef: scope.local_room_ref,
    environmentBindingRef: "environment:resident", sourceCurrent: true,
    ownerPlayerRef: "player:resident", capabilities: scope.capabilities,
    authorityCurrent: true, worldLoaded: true, playerSafe: true,
    manualOverrideInactive: true });
  const holdNative = vi.fn(async () => undefined);
  const stopNative = vi.fn(async () => undefined);
  let finishVerification!: (value: { verified: boolean;
    evidenceRef: string | null }) => void;
  let verification: Promise<{ verified: boolean; evidenceRef: string | null }> = Promise.resolve({ verified: true,
    evidenceRef: "evidence:verified" });
  const dependencies = { setupStore: store, review, readLive: async () => facts(),
    ...(chest ? { responsesConfigured: false, assertResponsesReviewed: () => {
      throw new Error("test_subscriber_has_no_personal_responses_grant");
    } } : {}),
    readSource: async () => ({ facts: facts(), dependencyRevision: 1,
      responsesReleaseCurrent: false, observation: {}, events: [],
      menu: { model: "gpt-5", session_id: controller.session.inspect().session_id,
        task_id: controller.session.inspect().active_task?.id ?? "task:none",
        task_generation: controller.session.inspect().task_generation || 1,
        task_revision: controller.session.inspect().active_task?.revision ?? 1,
        world_id: "world:resident", profile: "movement",
        capabilities: ["follow"], objective: "Follow",
        observation_summary: "A loaded safe path", event_summaries: [],
        checkpoint_summary: "" } }),
    transport: async () => { throw new Error("no_provider_call"); },
    execute: async () => { throw new Error("no_effect_call"); },
    holdNative, stopNative, verifyCompletion: () => verification,
    now: () => new Date() } as unknown as
    Parameters<typeof CompanionResidentDesktopSession.createReviewed>[1];
  controller = CompanionResidentDesktopSession.createReviewed(directory,
    dependencies);
  return { controller, directory, dependencies, holdNative, stopNative,
    deferVerification: () => {
      verification = new Promise(resolve => { finishVerification = resolve; });
      return (value: { verified: boolean; evidenceRef: string | null }) =>
        finishVerification(value);
    } };
}

describe("resident EXE controller assembly", () => {
  function responsesChest(nearSource: boolean) {
    const f = fixture({ ...chestPlan, decision_driver: "responses" });
    // Unit fixture stands in for the installed broker's allowance assertion.
    f.dependencies.assertResponsesReviewed = vi.fn();
    f.dependencies.responsesConfigured = true;
    let position = nearSource ? { x: 113.5, y: 70, z: 109.5 } : { x: 99, y: 70, z: 109 };
    const read = f.dependencies.readSource;
    vi.spyOn(f.dependencies, "readSource").mockImplementation(async () =>
      ({ ...await read(), responsesReleaseCurrent: true,
        observation: { actor: position, observed_at_ms: Date.now() } }));
    const choose = (action: string) => Response.json({ object: "response", status: "completed",
      output: [{ type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: JSON.stringify({ action }) }] }] });
    const decide: CompanionResidentProgramTransport = async menu => {
      const turn = menu.chest_turn!;
      const action = turn.available_actions.find(candidate => candidate !== "pause");
      return choose(action ?? "pause");
    };
    const transport = vi.spyOn(f.dependencies, "transport").mockImplementation(decide);
    const execute = vi.spyOn(f.dependencies, "execute").mockImplementation(async (_effectId, effect) => {
      if (effect.kind === "navigate") {
        const { x, y, z } = effect.target;
        position = { x: x + 0.5, y, z: z + 0.5 };
        return { outcome: "measured_success", evidenceRef: `native:movement:1:${x}:${y}:${z}:completed` };
      }
      if (effect.kind !== "chest_transfer") throw new Error("test_effect_outside_chest_job");
      return { outcome: "measured_success", evidenceRef: effect.leg === "withdraw"
        ? "native:chest:withdraw:128:123:5:10:0:0" : "native:chest:deposit:123:123:10:5:0:5" };
    });
    const start = async () => {
      await f.controller.resume();
      await f.controller.startTask({ id: "task:chests", profile: "chest_transfer",
        objective: "Spike, move five cobblestone from Chest A to Chest B." });
    };
    return { ...f, choose, transport, execute, start,
      moveTo: (next: typeof position) => { position = next; } };
  }

  it.each([false, true])("uses Responses for each settled chest decision (near A: %s)", async nearSource => {
    const f = responsesChest(nearSource);
    try {
      await f.start();
      await vi.waitFor(() => expect(f.controller.inspect()).toMatchObject({
        active_task: { status: "completed" }, chest_responses_choice: "deposit",
        chest_transfer_result: { sourceBefore: 128, sourceAfter: 123,
          destinationBefore: 0, destinationAfter: 5 },
      }), { timeout: 3_000 });
      const menus = f.transport.mock.calls.map(([menu]) => menu);
      expect(menus.map(menu => menu.chest_turn!.available_actions[0])).toEqual([
        ...(nearSource ? [] : ["approach_source"]), "withdraw", "approach_destination", "deposit",
      ]);
      expect(menus.at(-1)?.event_summaries).toEqual(expect.arrayContaining([
        expect.stringContaining("native:chest:withdraw:128:123:5:10"),
        expect.stringContaining("native:movement:1:115:70:109:completed"),
      ]));
      expect(menus.at(-1)?.chest_turn).toMatchObject({ measured_source_count: 123, carried_for_job: 5 });
      const { signal: _signal, ...firstMenu } = menus[0];
      const request = buildCompanionResidentProviderRequest(firstMenu);
      expect(request).toMatchObject({ store: false, tools: [],
        text: { format: { name: "helix_companion_chest_action" } } });
      expect(request.input[1].content).not.toContain("observation_summary");
      expect(f.execute).toHaveBeenCalledTimes(nearSource ? 3 : 4);
      expect(f.controller.inspect().chest_transfer_progress?.[0].state)
        .toBe(nearSource ? "skipped" : "confirmed");
    } finally { await f.controller.stopNow(); }
  });

  it("waits for the original withdrawal receipt after a lost reply without withdrawing twice", async () => {
    const f = responsesChest(true);
    let pickedId: string | undefined;
    f.execute.mockImplementationOnce(async effectId => {
      pickedId = effectId;
      return { outcome: "uncertain", evidenceRef: null };
    });
    const receipt = vi.fn<(effectId: string) => string | null>(() => null);
    f.dependencies.readRecoveredChest = receipt;
    try {
      await f.start();
      await vi.waitFor(() => expect(receipt).toHaveBeenCalledWith(pickedId));
      expect(f.transport).toHaveBeenCalledOnce();
      expect(f.execute).toHaveBeenCalledOnce();
      receipt.mockImplementation(effectId => effectId === pickedId
        ? "native:chest:withdraw:128:123:5:10:0:0" : null);
      await vi.waitFor(() => expect(f.controller.inspect()).toMatchObject({
        active_task: { status: "completed" }, chest_transfer_result: { sourceAfter: 123, destinationAfter: 5 },
      }), { timeout: 5_000 });
      expect(f.execute.mock.calls.filter(([, effect]) =>
        effect.kind === "chest_transfer" && effect.leg === "withdraw")).toHaveLength(1);
      expect(f.transport.mock.calls[1][0].event_summaries).toContain(
        "chest_transfer reconciled_success native:chest:withdraw:128:123:5:10:0:0");
    } finally { await f.controller.stopNow(); }
  });

  it("holds without movement when Responses selects deposit before withdrawal", async () => {
    const f = responsesChest(true);
    f.transport.mockImplementationOnce(async () => f.choose("deposit"));
    try {
      await f.start();
      await vi.waitFor(() => expect(f.controller.inspect()).toMatchObject({
        status: "paused", hold_reason: "resident_chest_model_action_invalid",
      }));
      expect(f.execute).not.toHaveBeenCalled();
    } finally { await f.controller.stopNow(); }
  });

  it("holds without using a choice from an observation that changed during the model call", async () => {
    const f = responsesChest(true);
    f.transport.mockImplementationOnce(async () => {
      f.moveTo({ x: 99, y: 70, z: 109 });
      return f.choose("withdraw");
    });
    try {
      await f.start();
      await vi.waitFor(() => expect(f.controller.inspect()).toMatchObject({
        status: "paused", hold_reason: "model_dependencies_changed",
      }));
      expect(f.execute).not.toHaveBeenCalled();
    } finally { await f.controller.stopNow(); }
  });

  it("requires Responses approval for the opted-in chest job", async () => {
    const f = responsesChest(true);
    f.dependencies.assertResponsesReviewed = () => {
      throw new Error("setup_contract_responses_not_selected");
    };
    try {
      await expect(f.start()).rejects.toThrow("setup_contract_responses_not_selected");
      expect(f.transport).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
    } finally { await f.controller.stopNow(); }
  });

  it("discards a late Responses choice after Stop", async () => {
    const f = responsesChest(true);
    let reply!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { reply = resolve; });
    f.transport.mockImplementationOnce(() => pending);
    await f.start();
    await vi.waitFor(() => expect(f.transport).toHaveBeenCalledOnce());
    await f.controller.stopNow();
    reply(f.choose("withdraw"));
    await vi.waitFor(() => expect(f.controller.inspect().chest_responses_pending).toBeUndefined());
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("starts and resumes a reviewed direct Follow without planning or sharing reads", async () => {
    const f = fixture();
    const transport = vi.spyOn(f.dependencies, "transport");
    const readSource = vi.spyOn(f.dependencies, "readSource");
    const input = { id: "task:direct", profile: "movement" as const, objective: "Spike, follow me!" };
    f.dependencies.responsesConfigured = false;
    const reviewResponses = vi.fn(() => { throw new Error("setup_contract_responses_not_selected"); });
    f.dependencies.assertResponsesReviewed = reviewResponses;
    try {
      await f.controller.resume();
      await expect(f.controller.startTask(input)).rejects.toThrow("resident_direct_follow_client_unavailable");
      f.dependencies.supportsDirectFollow = () => true;
      await expect(f.controller.startTask({ ...input, objective: "Follow me to the door" }))
        .rejects.toThrow("setup_contract_responses_not_selected");
      expect(reviewResponses).toHaveBeenCalledOnce();
      f.dependencies.inspectLocalDistance = () => 1.9;
      await f.controller.startTask(input);
      expect(f.controller.inspect()).toMatchObject({ loop: null, completion_available: false,
        follow_distance_blocks: 1.9,
        active_task: { id: input.id, status: "active", direct_follow: true } });
      await f.controller.pause();
      expect(f.controller.inspect()).not.toHaveProperty("follow_distance_blocks");
      await f.controller.resume();
      expect(readSource).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
      expect(reviewResponses).toHaveBeenCalledOnce();
      await f.controller.stopNow();
      expect(f.stopNative).toHaveBeenCalledOnce();
    } finally {
      if (f.controller.inspect().status !== "stopped") await f.controller.stopNow();
    }
  });
  it.each([null, "room_transport_failed", "companion_source_observation_stale"])(
    "runs the reviewed chest route without a model call (read failure: %s)", async readFailure => {
    const f = fixture(chestPlan);
    const transport = vi.spyOn(f.dependencies, "transport");
    const readLive = vi.spyOn(f.dependencies, "readLive");
    const execute = vi.spyOn(f.dependencies, "execute")
      .mockImplementationOnce(async () => {
        expect(f.controller.inspect()).toMatchObject({
          chest_transfer_progress: [
            { step: "approach_source", state: "in_progress" },
            { step: "withdraw", state: "pending" },
            { step: "approach_destination", state: "pending" },
            { step: "deposit", state: "pending" },
          ],
        });
        if (readFailure)
          readLive.mockRejectedValueOnce(new NativeRoomConnectionError(readFailure));
        return { outcome: "measured_success",
          evidenceRef: "native:movement:1:113:70:109:completed" };
      })
      .mockResolvedValueOnce({ outcome: "measured_success", evidenceRef: "native:chest:withdraw:128:123:5:10:0:0" })
      .mockResolvedValueOnce({ outcome: "measured_success", evidenceRef: "native:movement:2:115:70:109:completed" })
      .mockResolvedValueOnce({ outcome: "measured_success", evidenceRef: "native:chest:deposit:123:123:10:5:0:5" });
    try {
      await f.controller.resume();
      const input = { id: "task:chests", profile: "chest_transfer", objective: "Move the five items" } as const;
      await expect(f.controller.startTask({ ...input, expectedSessionId: "5f375a31-2171-43d0-ade4-e38e70357916" }))
        .rejects.toThrow("resident_desktop_session_changed");
      expect(execute).not.toHaveBeenCalled();
      await f.controller.startTask({ ...input, expectedSessionId: f.controller.inspect().session_id });
      await vi.waitFor(() => expect(f.controller.inspect()).toMatchObject({
        active_task: { id: input.id, status: "completed" },
        chest_transfer_progress: [
          { step: "approach_source", state: "confirmed" },
          { step: "withdraw", state: "confirmed" },
          { step: "approach_destination", state: "confirmed" },
          { step: "deposit", state: "confirmed" },
        ],
        chest_transfer_result: { sourceBefore: 128, sourceAfter: 123,
          destinationBefore: 0, destinationAfter: 5, count: 5 } }), { timeout: 3_000 });
      expect(execute.mock.calls.map(call => call[1])).toEqual([
        { kind: "navigate", target: chestPlan.source.approach },
        { kind: "chest_transfer", leg: "withdraw" },
        { kind: "navigate", target: chestPlan.destination.approach },
        { kind: "chest_transfer", leg: "deposit" },
      ]);
      expect(transport).not.toHaveBeenCalled();
      await expect(f.controller.startTask({ ...input, id: "another-task" }))
        .rejects.toThrow("resident_chest_job_already_started");
      expect(execute).toHaveBeenCalledTimes(4);
    } finally { await f.controller.stopNow(); }
  });

  it.each(["source", "destination"] as const)(
    "retries a measured heartbeat interruption during the %s approach only once", async side => {
      const f = fixture(chestPlan);
      const watch = chestPlan[side].approach;
      const readLive = vi.spyOn(f.dependencies, "readLive");
      let interrupted = false;
      const execute = vi.spyOn(f.dependencies, "execute").mockImplementation(async (_id, effect) => {
        if (effect.kind === "navigate") {
          const { x, y, z } = effect.target;
          if (!interrupted && x === watch.x && y === watch.y && z === watch.z) {
            interrupted = true;
            readLive.mockRejectedValueOnce(new NativeRoomConnectionError("room_transport_failed"));
            return { outcome: "measured_rejection",
              evidenceRef: `native:movement:1:${x}:${y}:${z}:resident_actor_status_unavailable` };
          }
          return { outcome: "measured_success", evidenceRef: `native:movement:2:${x}:${y}:${z}:completed` };
        }
        if (effect.kind !== "chest_transfer") throw Error("Unexpected effect");
        return { outcome: "measured_success", evidenceRef: effect.leg === "withdraw"
          ? "native:chest:withdraw:128:123:5:10:0:0" : "native:chest:deposit:123:123:10:5:0:5" };
      });
      try {
        await f.controller.resume();
        await f.controller.startTask({ id: "task:chests", profile: "chest_transfer", objective: "Move five" });
        await vi.waitFor(() => expect(f.controller.inspect()).toMatchObject({
          active_task: { status: "completed" },
          chest_transfer_result: { sourceAfter: 123, destinationAfter: 5, count: 5 },
        }), { timeout: 4_000 });
        const steps = execute.mock.calls.map(([id, effect]) => ({ id, effect }));
        const moves = steps.filter(({ effect }) =>
          effect.kind === "navigate" && effect.target.x === watch.x);
        expect(moves).toHaveLength(2);
        expect(moves[0].id).not.toBe(moves[1].id);
        expect(steps.filter(({ effect }) => effect.kind === "chest_transfer")
          .map(({ effect }) => effect)).toEqual([
          { kind: "chest_transfer", leg: "withdraw" }, { kind: "chest_transfer", leg: "deposit" },
        ]);
        expect(execute).toHaveBeenCalledTimes(5);
      } finally { await f.controller.stopNow(); }
    });

  it.each([
    { outcome: "measured_rejection", evidenceRef: "native:movement:1:113:70:109:resident_actor_status_unavailable",
      attempts: 2, reason: "resident_actor_status_unavailable" },
    { outcome: "measured_rejection", evidenceRef: "native:movement:1:113:70:109:manual_override",
      attempts: 1, reason: "manual_override" },
    { outcome: "uncertain", evidenceRef: null, attempts: 1, reason: "unconfirmed" },
  ] as const)("holds a chest job after $attempts attempts when its approach reports $reason",
    async ({ outcome, evidenceRef, attempts, reason }) => {
      const f = fixture(chestPlan);
      const execute = vi.spyOn(f.dependencies, "execute").mockResolvedValue({ outcome, evidenceRef });
      try {
        await f.controller.resume();
        await f.controller.startTask({ id: "task:chests", profile: "chest_transfer", objective: "Move five" });
        const expectHeld = () => expect(f.controller.inspect()).toMatchObject({
          status: "paused", hold_reason: "chest_approach_source_" + reason,
        });
        await vi.waitFor(expectHeld);
        await f.controller.resume();
        await vi.waitFor(expectHeld);
        expect(execute).toHaveBeenCalledTimes(attempts);
        expect(execute.mock.calls.every(([, effect]) => effect.kind === "navigate")).toBe(true);
      } finally { await f.controller.stopNow(); }
    });

  it.each(["expires", "is revoked"])(
    "never withdraws after authority %s during the observation retry", async gate => {
      vi.useFakeTimers();
      const f = fixture(chestPlan);
      const readLive = vi.spyOn(f.dependencies, "readLive");
      const transport = vi.spyOn(f.dependencies, "transport");
      const execute = vi.spyOn(f.dependencies, "execute").mockImplementationOnce(async () => {
        readLive.mockRejectedValueOnce(new NativeRoomConnectionError("room_transport_failed"));
        return { outcome: "measured_success",
          evidenceRef: "native:movement:1:113:70:109:completed" };
      });
      try {
        await f.controller.resume();
        if (gate === "expires") await vi.advanceTimersByTimeAsync(3_599_500);
        await f.controller.startTask({ id: "task:chests", profile: "chest_transfer",
          objective: "Move five" });
        await vi.advanceTimersByTimeAsync(180);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(f.holdNative).toHaveBeenCalledWith("room_transport_failed");

        const { review, setupStore } = f.dependencies;
        if (gate === "is revoked")
          setupStore.revokeOwner({ requestId: review.requestId, owner: review.identity });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(f.controller.inspect()).toMatchObject({
          status: "paused",
          hold_reason: gate === "expires" ? "session_expired" : "owner_review_not_current",
        });
        expect(f.controller.inspect().chest_transfer_result).toBeUndefined();
        expect(execute).toHaveBeenCalledTimes(1);
        expect(transport).not.toHaveBeenCalled();
      } finally {
        await f.controller.stopNow();
        vi.useRealTimers();
      }
    });

  it("holds at an unconfirmed pickup and never offers it again on resume", async () => {
    const f = fixture(chestPlan);
    const execute = vi.spyOn(f.dependencies, "execute")
      .mockResolvedValueOnce({ outcome: "measured_success", evidenceRef: "native:movement:1:113:70:109:completed" })
      .mockRejectedValueOnce(new Error("pickup_reply_lost"));
    let reopened: CompanionResidentDesktopSession | undefined;
    try {
      await f.controller.resume();
      await f.controller.startTask({ id: "task:chests", profile: "chest_transfer", objective: "Move five" });
      const held = () => expect((reopened ?? f.controller).inspect()).toMatchObject({
        status: "paused", hold_reason: "chest_withdraw_unconfirmed",
      });
      await vi.waitFor(held);
      reopened = await CompanionResidentDesktopSession.reopen(f.directory, f.dependencies);
      await reopened.resume();
      await vi.waitFor(held);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(reopened.inspect().chest_transfer_result).toBeUndefined();
    } finally {
      await (reopened ?? f.controller).stopNow();
    }
  });

  it.each(["missing", "other effect", "other target", "expired", "matched"])(
    "keeps or recovers a pending placement after restart with a %s receipt",
    async receiptStatus => {
      const f = fixture();
      await f.controller.resume();
      const directory = path.join(f.directory, "tasks", "1");
      f.controller.session.startTask({ id: "task:place", profile: "construction",
        objective: "Build the resumed section", missionDirectory: directory });
      const sessionId = f.controller.inspect().session_id;
      const ledger = new CompanionResidentEffectLedger(directory, sessionId, "task:place", 1);
      const effect = helixCompanionResidentEffectSchema.parse({
        kind: "native_place", item: "minecraft:cobblestone",
        target: { x: 7, y: 64, z: 9 } });
      if (effect.kind !== "native_place") throw new Error("expected_native_placement");
      const effectKey = "program:1:step:1";
      const { intent } = ledger.begin({ capability: "native_place", effectKey, effect,
        payloadHash: "sha256:" + createHash("sha256").update(JSON.stringify(effect)).digest("hex") });
      const read = vi.fn(async () => receiptStatus === "missing" ? null : ({
        effect_id: receiptStatus === "other effect" ? randomUUID() : intent.effect_id,
        item: effect.item,
        target: receiptStatus === "other target" ? { ...effect.target, y: 65 } : effect.target,
        count_before: 5, count_after: 4,
        observedAtMs: Date.now() - (receiptStatus === "expired" ? 2_001 : 0),
      }));
      f.dependencies.readRecoveredPlacement = read;
      const execute = vi.spyOn(f.dependencies, "execute");
      const reopened = await CompanionResidentDesktopSession.reopen(f.directory, f.dependencies);
      try {
        if (receiptStatus === "matched") {
          await reopened.resume();
          expect(reopened.inspect().status).toBe("running");
        } else {
          await expect(reopened.resume()).rejects.toThrow("resident_placement_recovery_unconfirmed");
          expect(reopened.inspect().status).toBe("paused");
        }
        const saved = new CompanionResidentEffectLedger(directory, sessionId, "task:place", 1);
        expect(saved.recent()).toHaveLength(1);
        expect(saved.inspect(effectKey)?.result?.outcome).toBe(
          receiptStatus === "matched" ? "reconciled_success" : undefined);
        expect(read).toHaveBeenCalledOnce();
        expect(execute).not.toHaveBeenCalled();
      } finally {
        await reopened.stopNow();
        await f.controller.stopNow();
      }
    });

  it.each(["missing", "other effect", "other recipe", "other output", "expired", "matched"])(
    "keeps or recovers an uncertain craft after restart with a %s receipt", async receiptStatus => {
      const f = fixture();
      await f.controller.resume();
      const taskId = "task:craft";
      const directory = path.join(f.directory, "tasks", "1");
      f.controller.session.startTask({ id: taskId, profile: "construction",
        objective: "Craft planks for the wall", missionDirectory: directory });
      const sessionId = f.controller.inspect().session_id;
      const ledger = new CompanionResidentEffectLedger(directory, sessionId, taskId, 1);
      const effect = { kind: "craft" as const, recipe: "minecraft:oak_planks",
        output: "minecraft:oak_planks", grid: [0, -1, -1, -1], table: null };
      const effectKey = "program:1:step:1";
      const { intent } = ledger.begin({ capability: "craft", effectKey, effect,
        payloadHash: "sha256:" + createHash("sha256").update(JSON.stringify(effect)).digest("hex") });
      ledger.settle(intent.effect_id, "uncertain", null);
      f.controller.session.setTaskWaiting("effect_needs_reconciliation", new Date());
      f.dependencies.readRecoveredCraft = async () => receiptStatus === "missing" ? null : ({
        effect_id: receiptStatus === "other effect" ? randomUUID() : intent.effect_id,
        recipe: receiptStatus === "other recipe" ? "minecraft:birch_planks" : effect.recipe,
        output: receiptStatus === "other output" ? "minecraft:birch_planks" : effect.output,
        count: 4, revision: 3, state_hash: "sha256:" + "a".repeat(64),
        observedAtMs: Date.now() - (receiptStatus === "expired" ? 2_001 : 0),
      });
      const execute = vi.spyOn(f.dependencies, "execute");
      const reopened = await CompanionResidentDesktopSession.reopen(f.directory, f.dependencies);
      try {
        if (receiptStatus === "matched") {
          await reopened.resume();
          expect(reopened.inspect().active_task?.status).toBe("active");
        } else {
          await expect(reopened.resume()).rejects.toThrow("resident_craft_recovery_unconfirmed");
          expect(reopened.inspect().status).toBe("paused");
        }
        const saved = new CompanionResidentEffectLedger(directory, sessionId, taskId, 1);
        expect(saved.recent()).toHaveLength(1);
        expect(saved.inspect(effectKey)?.result?.outcome).toBe(
          receiptStatus === "matched" ? "reconciled_success" : "uncertain");
        expect(execute).not.toHaveBeenCalled();
      } finally {
        await reopened.stopNow();
        await f.controller.stopNow();
      }
    });

  it("keeps direct Follow independent of a cancelled task's delayed model reply", async () => {
    const f = fixture();
    f.dependencies.supportsDirectFollow = () => true;
    const readSource = f.dependencies.readSource;
    f.dependencies.readSource = async status => ({
      ...await readSource(status), responsesReleaseCurrent: true,
    });
    const reply = Promise.withResolvers<Response>();
    const transport = vi.spyOn(f.dependencies, "transport").mockReturnValue(reply.promise);
    const execute = vi.spyOn(f.dependencies, "execute");
    try {
      await f.controller.resume();
      await f.controller.startTask({ id: "task:old", objective: "Follow", profile: "movement" });
      await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
      const old = f.controller.inspect();
      const journalId = createHash("sha256").update(`${old.session_id}\0task:old\0${old.active_task!.generation}`)
        .digest("hex").slice(0, 24);
      const journal = path.join(old.active_task!.mission_directory!, `resident-program-${journalId}.json`);
      const readJournal = () => JSON.parse(readFileSync(journal, "utf8"));
      expect(readJournal().pending).not.toBeNull();
      await f.controller.cancelTask();
      const follow = { id: "task:direct", objective: "Follow me", profile: "movement" as const };
      await f.controller.startTask(follow);
      expect(transport.mock.calls[0][0].signal.aborted).toBe(true);
      reply.resolve(Response.json({ object: "response", status: "completed",
        output: [{ type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: JSON.stringify({
            source: "function step(api) { return api.follow(); }", rationale_code: "follow_owner",
          }) }] }] }));
      await vi.waitFor(() => expect(readJournal()).toMatchObject({ pending: null, program: null }));
      expect(f.controller.inspect()).toMatchObject({
        loop: null, active_task: { id: follow.id, status: "active", direct_follow: true },
      });
      expect(transport).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      reply.resolve(new Response(null, { status: 503 }));
      await f.controller.stopNow();
    }
  });

  it("holds native effects and asks for one repair of a rejected sandbox step", async () => {
    const f = fixture();
    const readSource = f.dependencies.readSource;
    f.dependencies.readSource = async status => ({
      ...await readSource(status), responsesReleaseCurrent: true,
    });
    const reply = (source: string) => Response.json({
      object: "response", status: "completed",
      output: [{ type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text",
          text: JSON.stringify({ source, rationale_code: "follow_owner" }) }] }],
    });
    const transport = vi.spyOn(f.dependencies, "transport")
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(reply("function step(api) { return api.inventory().count ? api.follow() : api.stay(); }"))
      .mockResolvedValueOnce(reply("function step(api) { return api.complete(); }"));
    const execute = vi.spyOn(f.dependencies, "execute");
    try {
      await f.controller.resume();
      await f.controller.startTask({ id: "task:repair", objective: "Follow",
        profile: "movement" });
      await vi.waitFor(() =>
        expect(f.controller.inspect().active_task?.status).toBe("completed"),
      { timeout: 12_000 });
      expect(transport).toHaveBeenCalledTimes(3);
      expect(transport.mock.calls[2][0].event_summaries.join(" "))
        .toContain("rejected before native dispatch (sandbox_execution_failed)");
      expect(f.holdNative).toHaveBeenCalledWith("sandbox_revision_required");
      expect(execute).not.toHaveBeenCalled();
    } finally { await f.controller.stopNow(); }
  }, 15_000);
  it("uses the current task's durable construction plan before completion", async () => {
    const f = fixture();
    f.dependencies.completionAvailable = true;
    f.dependencies.completionProfiles = ["construction"];
    await f.controller.resume();
    await f.controller.startTask({ id: "task:build", objective: "Build a wall",
      profile: "construction" });
    const state = f.controller.inspect();
    const directory = state.active_task?.mission_directory;
    expect(directory).toBeTruthy();
    const plan = new CompanionResidentBuildPlan(directory!, state.session_id,
      "task:build", 1);
    plan.record("program:1:step:1", { kind: "expect_block",
      target: { x: 5, y: 64, z: 5 }, block: "minecraft:cobblestone" });
    const check = vi.spyOn(f.dependencies, "verifyCompletion")
      .mockImplementation(async (ledger, savedPlan) => {
        expect(ledger?.recordedBuildEffects()).toEqual([]);
        expect(savedPlan?.targets()).toEqual([{ x: 5, y: 64, z: 5,
          block: "minecraft:cobblestone" }]);
        return { verified: false, evidenceRef: null };
      });
    await expect(f.controller.completeTask()).rejects.toThrow(
      "resident_desktop_completion_unverified");
    expect(check).toHaveBeenCalledTimes(1);
    expect(f.controller.inspect().active_task?.status).toBe("active");
    await f.controller.stopNow();
  });

  it("does not admit a task profile without a live execution lane", async () => {
    const f = fixture();
    f.dependencies.availableProfiles = ["movement"];
    expect(f.controller.inspect().available_profiles).toEqual(["movement"]);
    await f.controller.resume();
    await expect(f.controller.startTask({ id: "task:build",
      objective: "Build a wall", profile: "construction" }))
      .rejects.toThrow("resident_desktop_profile_not_available");
    expect(f.controller.inspect().active_task).toBeNull();
    await f.controller.stopNow();
  });

  it("keeps the reviewed hour across two tasks with a native handoff", async () => {
    const f = fixture();
    await f.controller.resume();
    await f.controller.startTask({ id: "task:first", objective: "Follow",
      profile: "movement" });
    await expect(f.controller.completeTask()).resolves.toBe("evidence:verified");
    expect(f.holdNative).toHaveBeenCalledWith("task_completed");
    await f.controller.startTask({ id: "task:second", objective: "Build",
      profile: "construction" });
    expect(f.controller.inspect().active_task).toMatchObject({
      id: "task:second", generation: 2, status: "active" });
    await f.controller.stopNow();
    expect(f.stopNative).toHaveBeenCalledTimes(1);
    expect(f.controller.inspect().status).toBe("stopped");
  });

  it("cancels a paused task without starting effects and accepts a corrected task after Resume", async () => {
    const f = fixture();
    await f.controller.resume();
    await f.controller.startTask({ id: "task:first", objective: "Follow",
      profile: "movement" });
    await f.controller.pause();
    await f.controller.cancelTask();
    expect(f.controller.inspect()).toMatchObject({
      status: "paused", hold_reason: "task_cancelled",
      task_handoff_pending: false, active_task: { id: "task:first", status: "cancelled" },
    });
    expect(f.controller.session.effectSignal().aborted).toBe(true);
    expect(f.holdNative).toHaveBeenCalledWith("task_cancelled");
    await f.controller.resume();
    await f.controller.startTask({ id: "task:corrected", objective: "Follow the owner",
      profile: "movement" });
    expect(f.controller.inspect().active_task).toMatchObject({
      id: "task:corrected", generation: 2, status: "active" });
    await f.controller.stopNow();
  });

  it("rejects a completion proof arriving after direct Stop", async () => {
    const f = fixture();
    await f.controller.resume();
    await f.controller.startTask({ id: "task:first", objective: "Follow",
      profile: "movement" });
    const finish = f.deferVerification();
    const completion = f.controller.completeTask();
    await f.controller.stopNow();
    finish({ verified: true, evidenceRef: "evidence:late" });
    await expect(completion).rejects.toThrow(
      "resident_desktop_completion_unverified");
  });

  it("holds native effects before restart revalidation", async () => {
    const f = fixture();
    await f.controller.resume();
    await f.controller.startTask({ id: "task:first", objective: "Follow",
      profile: "movement" });
    const reopened = await CompanionResidentDesktopSession.reopen(
      f.directory, f.dependencies);
    expect(reopened.inspect().performance).toMatchObject({
      model_revision_attempts: 0, effect_attempts: 0 });
    expect(reopened.inspect().performance?.last_event_at).not.toBeNull();
    expect(f.holdNative).toHaveBeenCalledWith(
      "restart_revalidation_required");
    expect(reopened.inspect()).toMatchObject({ status: "paused",
      hold_reason: "restart_revalidation_required" });
    await reopened.stopNow();
    await f.controller.stopNow();
  });

  it("preserves a paused task when the native bridge is absent at restart", async () => {
    const f = fixture();
    await f.controller.resume();
    await f.controller.startTask({ id: "task:recover", objective: "Follow",
      profile: "movement" });
    f.holdNative.mockRejectedValueOnce(new Error("bridge_unavailable"));
    const reopened = await CompanionResidentDesktopSession.reopen(
      f.directory, f.dependencies);
    expect(reopened.inspect()).toMatchObject({ status: "paused",
      hold_reason: "restart_revalidation_required",
      active_task: { id: "task:recover", status: "active" } });
    expect(reopened.session.effectSignal().aborted).toBe(true);
    const wiredReader = f.dependencies.readSource;
    const readSource = vi.spyOn(f.dependencies, "readSource")
      .mockImplementationOnce(expectedStatus => {
        expect(expectedStatus).toBe("paused");
        expect(reopened.inspect().status).toBe("paused");
        expect(reopened.session.effectSignal().aborted).toBe(true);
        return wiredReader(expectedStatus);
      });
    const readLive = vi.spyOn(f.dependencies, "readLive");
    await reopened.resume();
    expect(readSource).toHaveBeenCalledWith("paused");
    expect(readLive).not.toHaveBeenCalled();
    expect(reopened.inspect()).toMatchObject({ status: "running",
      active_task: { id: "task:recover", status: "active" } });
    await reopened.stopNow();
    await f.controller.stopNow();
  });

  it("resumes a construction task while terrain is pending and Stop discards the late read", async () => {
    const f = fixture();
    await f.controller.resume();
    await f.controller.startTask({ id: "task:build", objective: "Build a wall",
      profile: "construction" });
    await f.controller.pause();
    const read = f.dependencies.readSource;
    let finishTerrain!: () => void;
    const gate = new Promise<void>(resolve => { finishTerrain = resolve; });
    const sample = vi.spyOn(f.dependencies, "readSource").mockImplementation(async status => {
      expect(status).not.toBe("paused");
      await gate;
      return read(status);
    });
    const transport = vi.spyOn(f.dependencies, "transport");
    const execute = vi.spyOn(f.dependencies, "execute");
    try {
      await f.controller.resume();
      expect(f.controller.inspect().status).toBe("running");
      await vi.waitFor(() => expect(sample).toHaveBeenCalled());
      expect(transport).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      await f.controller.stopNow();
      finishTerrain();
      await vi.waitFor(() => expect(f.controller.inspect().loop?.model_in_flight).toBe(false));
      expect(f.controller.inspect().status).toBe("stopped");
      expect(transport).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      finishTerrain();
      await f.controller.stopNow();
    }
  });

  it("holds a construction task if the lightweight Resume check reports a different world", async () => {
    const f = fixture();
    try {
      await f.controller.resume();
      await f.controller.startTask({ id: "task:build", objective: "Build a wall",
        profile: "construction" });
      await f.controller.pause();
      const native = f.dependencies.readLive;
      vi.spyOn(f.dependencies, "readLive").mockImplementation(async () => ({
        ...await native(), worldId: "world:wrong" }));
      const sample = vi.spyOn(f.dependencies, "readSource");
      await expect(f.controller.resume()).rejects.toThrow("resident_desktop_world_not_current");
      expect(f.controller.inspect().status).toBe("paused");
      expect(sample).not.toHaveBeenCalled();
    } finally { await f.controller.stopNow(); }
  });

  it("holds native effects when the timing journal is damaged", async () => {
    const f = fixture();
    await f.controller.resume();
    await f.controller.startTask({ id: "task:recover", objective: "Follow",
      profile: "movement" });
    const taskDirectory = f.controller.inspect().active_task?.mission_directory;
    expect(taskDirectory).toBeTruthy();
    writeFileSync(path.join(taskDirectory!, "resident-task-trace.jsonl"),
      "incomplete");
    const reopened = await CompanionResidentDesktopSession.reopen(
      f.directory, f.dependencies);
    expect(reopened.inspect()).toMatchObject({ status: "paused",
      hold_reason: "restart_revalidation_required", performance: null });
    expect(f.holdNative).toHaveBeenCalledWith(
      "restart_revalidation_required");
    await reopened.stopNow();
    await f.controller.stopNow();
  });

  it("rejects a new task when the world source changed before admission", async () => {
    const f = fixture();
    await f.controller.resume();
    const original = f.dependencies.readLive;
    vi.spyOn(f.dependencies, "readLive").mockImplementation(async () => ({
      ...await original(), sourceCurrent: false }));
    await expect(f.controller.startTask({ id: "task:stale",
      objective: "Follow", profile: "movement" })).rejects.toThrow(
        "resident_desktop_world_not_current");
    expect(f.controller.inspect().active_task).toBeNull();
    await f.controller.stopNow();
  });

  it("rejects a task admission whose world read returns after owner Stop", async () => {
    const f = fixture();
    await f.controller.resume();
    const original = f.dependencies.readLive;
    let finish!: (value: Awaited<ReturnType<typeof original>>) => void;
    vi.spyOn(f.dependencies, "readLive").mockImplementation(() =>
      new Promise(resolve => { finish = resolve; }));
    const start = f.controller.startTask({ id: "task:late",
      objective: "Follow", profile: "movement" });
    await f.controller.stopNow();
    finish(await original());
    await expect(start).rejects.toThrow("resident_desktop_world_not_current");
    expect(f.controller.inspect().active_task).toBeNull();
  });

  it("holds a durable task if its scheduler journal cannot open", async () => {
    const f = fixture();
    await f.controller.resume();
    writeFileSync(path.join(f.directory, "tasks"), "occupied");
    await expect(f.controller.startTask({ id: "task:blocked",
      objective: "Follow", profile: "movement" })).rejects.toThrow();
    expect(f.controller.inspect()).toMatchObject({ status: "paused",
      hold_reason: "task_loop_start_failed",
      active_task: { id: "task:blocked", status: "active" } });
    expect(f.holdNative).toHaveBeenCalledWith("task_loop_start_failed");
    await f.controller.stopNow();
  });
});
