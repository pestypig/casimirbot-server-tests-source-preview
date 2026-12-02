import { describe, expect, it, vi } from "vitest";
import { CompanionResidentLauncher } from "../companion-resident-launch";
import { ResidentActorRevalidationError } from "../companion-resident-actor-preparation";
import { NativeRoomConnectionError } from "../../../shared-live-room-control/native-room-connection";

import { reviewedResidentLocalWorldRef } from "../companion-resident-local-command-target";

function fixture(cold = false, commands = false, reviewExpiry = 120_000,
  organic = false, responsesReviewed = !organic) {
  let time = 1_000;
  const requestId = "review:resident";
  const request = { requestId, identity: { profileRef: "owner" } as never,
    task: { id: "task:start", objective: "Follow me to the door",
      profile: commands ? "construction" as const : "movement" as const } };
  const state = { revision: 1, status: "paused", hold_reason: "initial_revalidation_required" as string | null,
    active_task: null as (typeof request.task & { status: string;
      clarification?: { question: string } }) | null,
    native_actor_uuid: undefined as string | undefined,
    available_profiles: organic ? [] : ["movement", "construction"] };
  let connected = false;
  let recoveryDue = false;
  let actorCurrent = false;
  let actorHeartbeatStale = false;
  const readActor = async () => {
    if (actorHeartbeatStale) throw new Error("resident_actor_heartbeat_stale");
    if (!actorCurrent) throw new Error("resident_actor_not_current");
    return { actorUuid: "actor:prepared" };
  };
  let actorRejection: { code: string; canRestage: boolean } | null = null;
  let sourceReady = true;
  let sourceEvidenceError: Error | null = null;
  let localSourceReady = true;
  let commandReady = false;
  const prepareCommand = vi.fn(async (input: { canStage: boolean; beforeStage: () => void }) => {
    if (commandReady) return "ready";
    if (!input.canStage) return "waiting";
    input.beforeStage();
    return "staged";
  });
  let worldStatus: "not_staged" | "pending" | "confirmation_required" | "ready" | "not_open" |
    "different_world" | "expired" = "not_staged";
  const retryWorldObservation = vi.fn(async (_input: { recheckReview: () => void }): Promise<number | null> => null);
  const startGame = vi.fn(async () => {});
  const inspectHostedSource = vi.fn(async () => {});
  const stageWorld = vi.fn(async () => {
    worldStatus = "pending";
    return { gameDirectory: "exact-game-dir", worldFolder: "Review Save" };
  });
  const selectForLaunch = vi.fn(async () => ({
    gameDirectory: "exact-game-dir", worldFolder: "Review Save",
  }));
  let reviewCurrent = true;
  const resume = vi.fn(async () => {
    state.status = "running";
    state.revision++;
    if (state.active_task?.status === "waiting") {
      state.active_task.status = "active";
      state.revision++;
    }
  });
  const holdForTransportRecovery = vi.fn(async () => {
    state.status = "paused";
    state.hold_reason = "restart_revalidation_required";
    state.revision++;
    return true;
  });
  const resetDisconnectedTransport = vi.fn(() => {
    actorCurrent = false;
    recoveryDue = false;
    return true;
  });
  const startTask = vi.fn(async (task: typeof request.task) => {
    state.active_task = { ...task, status: "active" };
  });
  const stageSource = vi.fn(async ({ beforeStage }: { beforeStage: () => void }) =>
    beforeStage());
  const stageActor = vi.fn(async ({ recheckReview }: { recheckReview: () => void }) =>
    recheckReview());
  const isActorInboxVacant = vi.fn(async () => true);
  const stageInstall = vi.fn(async ({ recheckReview }: { recheckReview: () => void }) =>
    recheckReview());
  const ensureAllowance = vi.fn(async () => {});
  const fitBuildReference = vi.fn(async () => ({
    fit: null, world_id: "world:reviewed", evidence_ref: "probe:survey",
    observed_at: "2026-11-28T17:00:00.000Z",
  }));
  const store = {
    inspectAgent: () => ({ intent: { scopes: [
      { branch: "companion_resident_session", hosted_room_ref: "hosted",
        local_room_ref: "local", duration_seconds: 3_600, world_ref: "world:reviewed",
        capabilities: organic ? ["follow", "organic_excursion"] : commands ? ["command_build"] : ["follow"],
        ...(organic ? { organic_recording_id: "dc5c3930-d552-418a-9f74-a033b31548ad", organic_source_mode: "simulated" } : {}),
        environment_binding_ref: commands
          ? reviewedResidentLocalWorldRef("local", "world:reviewed") : "environment:old" },
      { branch: "shared_room", room_ref: "hosted", room_authority: "hosted",
        source_ingress: { local_room_ref: "local", world_folder: "Review Save" } },
      { branch: "task_pairing" },
      ...(responsesReviewed ? [{ branch: "responses_session", payer: "own_key", provider: "openai",
        duration_seconds: 3_600 }] : []),
    ] } }),
    approvedCompanionResidentSessionScope: () => {
      if (!reviewCurrent) throw new Error("revoked");
      return { reviewRef: "review:approved", expiresAtMs: reviewExpiry };
    },
  };
  let installRejection: { code: string; canRestage: boolean } | null = null;
  const prepareInstall = vi.fn(async () => {
    installRejection = null;
    return { expiresAtMs: 120_000, claimCode: "secret",
      scope: { world_id: "world:reviewed", session_id: "session:reviewed",
        actor_uuid: (await readActor()).actorUuid,
        review_id: "review:approved" } };
  });
  const native = {
    port: 23000, isConnected: () => connected,
    hasClaimedTransport: () => recoveryDue || connected,
    transportRecoveryDue: () => recoveryDue,
    resetDisconnectedTransport,
    worldOpen: { inspect: () => worldStatus, stage: stageWorld, retryObservation: retryWorldObservation,
      selectForLaunch },
    readCurrentSource: async () => {
      if (sourceEvidenceError) throw sourceEvidenceError;
      if (!sourceReady || (cold && worldStatus !== "ready"))
        throw new Error("resident_source_binding_missing");
      return { bindingId: "binding:hosted" };
    },
    localCommands: { prepare: prepareCommand },
    actorPreparation: {
      inspectClaimRejection: () => actorRejection,
      canReplaceExpiredUnclaimed: vi.fn((_expiresAtMs: number) => false),
      readCurrent: readActor,
      readForInitialInstall: vi.fn(readActor),
      prepare: vi.fn(async (_replaceExpiredUnclaimedAtMs?: number) => {
        if (!sourceReady) throw new Error("resident_source_binding_missing");
        actorRejection = null;
        return { expiresAtMs: 120_000, claimCode: "secret",
          recoveryActorId: state.native_actor_uuid };
      }),
    },
    handoff: {
      inspectClaimRejection: () => installRejection,
      prepare: prepareInstall,
    },
  };
  const stageLocalSource = vi.fn();
  const launcher = new CompanionResidentLauncher({
    ...(cold ? { startGame } : {}),
    localServiceBaseUrl: () => "http://127.0.0.1:1522",
    ensureLocalSource: async ({ canStage, beforeStage }) => {
      if (localSourceReady) return "ready";
      if (!canStage) return "waiting";
      beforeStage();
      stageLocalSource();
      return "staged";
    },
    store: store as never, ensureAllowance, fitBuildReference, now: () => time,
    stageActor, isActorInboxVacant, stageInstall, stageSource, inspectHostedSource,
    resolve: async () => ({ native, controller: { inspect: () => ({ ...state }),
      resume, startTask, holdForTransportRecovery } }) as never,
  });
  return { launcher, request, state, resume, startTask, stageActor, isActorInboxVacant, stageInstall, stageSource,
    prepareInstall, resetDisconnectedTransport, holdForTransportRecovery,
    loseTransport: () => { connected = false; recoveryDue = true; },
    setSourceReady: (ready: boolean) => { sourceReady = ready; },
    setSourceEvidenceError: (error: Error | null) => { sourceEvidenceError = error; },
    setLocalSourceReady: (ready: boolean) => { localSourceReady = ready; }, stageLocalSource,
    startGame, stageWorld, retryWorldObservation, selectForLaunch, prepareCommand, inspectHostedSource,
    worldPending: () => { worldStatus = "pending"; },
    worldNotOpen: () => { worldStatus = "not_open"; },
    commandReady: () => { commandReady = true; },
    worldConfirmation: () => { worldStatus = "confirmation_required"; },
    worldReady: () => { worldStatus = "ready"; },
    worldExpired: () => { worldStatus = "expired"; },
    elapse: (ms: number) => { time += ms; },
    differentWorld: () => { worldStatus = "different_world"; },
    ensureAllowance, fitBuildReference, connect: () => { connected = true; },
    disconnect: () => { connected = false; },
    readInitialActor: native.actorPreparation.readForInitialInstall,
    prepareActor: native.actorPreparation.prepare,
    canReplaceExpiredUnclaimed: native.actorPreparation.canReplaceExpiredUnclaimed,
    claimActor: () => { actorCurrent = true; },
    setActorHeartbeatStale: (stale: boolean) => { actorHeartbeatStale = stale; },
    rejectActor: (code: string, canRestage: boolean) => { actorRejection = { code, canRestage }; },
    rejectInstall: (code: string, canRestage: boolean) => {
      installRejection = { code, canRestage };
    },
    revoke: () => { reviewCurrent = false; } };
}

describe("reviewed companion launch", () => {
  it.each([
    ["resident_actor_world_not_current", "resident_actor_world_not_current"],
    ["upstream details are private", "companion_resident_actor_prepare_unconfirmed"],
  ])("reports a fixed preparation denial before staging an actor ticket (%s)", async (message, code) => {
    const f = fixture();
    f.prepareActor.mockRejectedValueOnce(new Error(message));
    await expect(f.launcher.advance(f.request)).rejects.toMatchObject({ code });
    expect(f.stageActor).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
  });

  it("discards an in-flight reference fit when its exact review is revoked", async () => {
    const f = fixture();
    const blueprint = { blueprint: { reference_sha256: "sha256:" + "a".repeat(64),
      cells: [{ x: 0, y: 0, z: 0, block: "minecraft:cobblestone" }] },
      foundations: [{ x: 0, y: -1, z: 0 }] };
    f.fitBuildReference.mockImplementationOnce(async () => {
      f.revoke();
      return { fit: null, world_id: "world:reviewed", evidence_ref: "probe:survey",
        observed_at: "2026-11-28T17:00:00.000Z" };
    });
    await expect(f.launcher.fitBuildReference(f.request, blueprint))
      .rejects.toThrow("revoked");
    expect(f.fitBuildReference).toHaveBeenCalledExactlyOnceWith(f.request.requestId, blueprint, undefined);
    expect(f.startTask).not.toHaveBeenCalled();
    expect(f.ensureAllowance).not.toHaveBeenCalled();
    await expect(f.launcher.fitBuildReference(f.request, blueprint))
      .rejects.toThrow("revoked");
    expect(f.fitBuildReference).toHaveBeenCalledOnce();
  });

  it("connects the approved simulator actor without a model allowance or task", async () => {
    const f = fixture(false, false, 120_000, true);
    const request = { ...f.request, task: { ...f.request.task, profile: "organic" as const } };
    await expect(f.launcher.advance(f.request)).rejects.toThrow("companion_resident_launch_profile_unavailable");
    expect(await f.launcher.advance(request)).toMatchObject({ status: "waiting_for_actor" });
    f.claimActor();
    expect(await f.launcher.advance(request)).toMatchObject({ status: "waiting_for_game_connection" });
    f.connect();
    expect(await f.launcher.advance(request)).toMatchObject({ status: "organic_ready" });
    expect(f.resume).toHaveBeenCalledOnce();
    expect(f.ensureAllowance).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
  });

  it("waits for fresh evidence when install preparation did not issue a ticket", async () => {
    const f = fixture();
    const advance = () => f.launcher.advance(f.request);
    await advance();
    f.setSourceReady(true);
    await advance();
    f.claimActor();
    f.prepareInstall.mockRejectedValueOnce(new Error("companion_source_observation_stale"));
    await expect(advance()).resolves.toMatchObject({ status: "waiting_for_actor",
      actor_revalidation_issue: "source_observation_pending" });
    expect(f.stageInstall).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();

    await expect(advance()).resolves.toMatchObject({ status: "waiting_for_game_connection" });
    expect(f.stageActor).toHaveBeenCalledTimes(1);
    expect(f.stageInstall).toHaveBeenCalledTimes(1);
    expect(f.prepareInstall).toHaveBeenLastCalledWith({ reusePreparedSource: true });
  });

  it("reports a fixed staging failure and keeps an unconfirmed install from replaying", async () => {
    const f = fixture();
    const advance = () => f.launcher.advance(f.request);
    await advance();
    f.setSourceReady(true);
    await advance();
    f.claimActor();
    f.stageInstall.mockRejectedValueOnce(new Error("resident_install_inbox_occupied"));
    await expect(advance()).rejects.toMatchObject({ code: "resident_install_inbox_occupied" });
    await expect(advance()).resolves.toMatchObject({ status: "waiting_for_game_connection" });
    expect(f.stageInstall).toHaveBeenCalledTimes(1);
  });

  it("restages once only when installation explicitly rejected stale evidence", async () => {
    const f = fixture();
    const advance = () => f.launcher.advance(f.request);
    await advance();
    f.setSourceReady(true);
    await advance();
    f.claimActor();
    await expect(advance()).resolves.toMatchObject({ status: "waiting_for_game_connection" });
    expect(f.stageInstall).toHaveBeenCalledTimes(1);
    const code = "resident_handoff_actor_heartbeat_stale";
    f.rejectInstall(code, true);
    await expect(advance()).resolves.toMatchObject({ status: "waiting_for_game_connection" });
    expect(f.stageInstall).toHaveBeenCalledTimes(2);
    f.rejectInstall(code, false);
    await expect(advance()).rejects.toMatchObject({ code });
    expect(f.stageInstall).toHaveBeenCalledTimes(2);
    expect(f.startTask).not.toHaveBeenCalled();
  });

  it("stages each native claim once, waits for Fabric, and starts the exact task", async () => {
    const f = fixture();
    const advance = () => f.launcher.advance(f.request);
    expect(await advance()).toMatchObject({ status: "waiting_for_actor" });
    expect(await advance()).toMatchObject({ status: "waiting_for_actor" });
    expect(f.stageActor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      expectedWorldFolder: "Review Save", ownerProfileId: "owner",
    }));
    f.claimActor();
    expect(await advance()).toMatchObject({ status: "waiting_for_game_connection" });
    expect(await advance()).toMatchObject({ status: "waiting_for_game_connection" });
    expect(f.stageInstall).toHaveBeenCalledTimes(1);
    expect(f.startTask).not.toHaveBeenCalled();
    f.connect();
    expect(await advance()).toEqual({ status: "task_started", task_id: f.request.task.id });
    expect(await advance()).toMatchObject({ status: "task_already_recorded" });
    expect(f.resume).toHaveBeenCalledTimes(1);
    expect(f.startTask).toHaveBeenCalledExactlyOnceWith(f.request.task);
    await expect(f.launcher.advance({ ...f.request, task: {
      ...f.request.task, objective: "A different instruction",
    } })).rejects.toThrow("companion_resident_launch_task_conflict");
  });

  it("revalidates the retained actor and resumes the same checkpoint without creating a task", async () => {
    const f = fixture(true);
    f.state.active_task = { ...f.request.task, status: "active" };
    f.state.hold_reason = "restart_revalidation_required";
    await expect(f.launcher.advance(f.request)).rejects.toThrow(
      "resident_actor_recovery_identity_missing");
    f.state.native_actor_uuid = "actor:prepared";
    f.worldReady();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_actor" });
    f.claimActor();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_game_connection" });
    expect(f.readInitialActor).not.toHaveBeenCalled();
    expect(f.stageInstall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      expectedActorId: "actor:prepared",
    }));
    f.connect();
    expect(await f.launcher.advance(f.request)).toEqual({
      status: "task_resumed", task_id: f.request.task.id,
    });
    expect(f.resume).toHaveBeenCalledOnce();
    expect(f.startGame).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "task_already_recorded" });
  });

  it("opens a closed reviewed world and holds the saved actor until the task is resumed", async () => {
    const f = fixture(true);
    const request = { ...f.request, task: { id: "task:wall",
      objective: "Finish the two-block Survival wall", profile: "construction" as const } };
    f.state.active_task = { ...request.task, status: "active" };
    f.state.hold_reason = "restart_revalidation_required";
    f.state.native_actor_uuid = "actor:prepared";
    const prepare = { ...request, prepareOnly: true };

    await expect(f.launcher.advance(prepare)).resolves.toMatchObject({ status: "waiting_for_world" });
    await vi.waitFor(() => expect(f.stageWorld).toHaveBeenCalledOnce());
    expect(f.selectForLaunch).toHaveBeenCalledExactlyOnceWith("Review Save");
    expect(f.startGame).toHaveBeenCalledOnce();
    expect(f.stageActor).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
    await expect(f.launcher.advance(prepare)).resolves.toMatchObject({ status: "waiting_for_world" });

    f.worldReady();
    await expect(f.launcher.advance(prepare)).resolves.toMatchObject({ status: "waiting_for_actor" });
    f.claimActor();
    await expect(f.launcher.advance(prepare)).resolves.toMatchObject({ status: "waiting_for_game_connection" });
    expect(f.stageInstall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      expectedActorId: "actor:prepared",
    }));
    f.connect();
    for (let poll = 0; poll < 2; poll++) {
      await expect(f.launcher.advance(prepare)).resolves.toEqual({
        status: "companion_ready_held", task_id: request.task.id,
      });
    }
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
    await expect(f.launcher.advance(request)).resolves.toEqual({
      status: "task_resumed", task_id: request.task.id,
    });
    expect(f.resume).toHaveBeenCalledOnce();
    expect(f.resetDisconnectedTransport).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
    expect(f.startGame).toHaveBeenCalledOnce();
    await expect(f.launcher.advance(prepare)).rejects.toMatchObject({
      code: "companion_resident_prepare_requires_hold",
    });
  });

  it.each(["active", "waiting"])("replaces a disconnected transport for the same %s task", async status => {
    const f = fixture();
    f.state.status = "running";
    f.state.active_task = { ...f.request.task, status };
    f.state.hold_reason = status === "waiting" ? "effect_needs_reconciliation" : null;
    f.state.native_actor_uuid = "actor:prepared";
    f.connect();
    f.disconnect();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "task_already_recorded" });
    expect(f.resetDisconnectedTransport).not.toHaveBeenCalled();
    f.loseTransport();
    f.holdForTransportRecovery.mockResolvedValueOnce(false);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_game_connection" });
    expect(f.resetDisconnectedTransport).not.toHaveBeenCalled();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_actor" });
    expect(f.resetDisconnectedTransport).toHaveBeenCalledOnce();
    f.claimActor();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_game_connection" });
    expect(f.stageInstall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      expectedActorId: "actor:prepared",
    }));
    f.connect();
    expect(await f.launcher.advance(f.request)).toEqual({ status: "task_resumed", task_id: f.request.task.id });
    expect(f.resume).toHaveBeenCalledOnce();
    expect(f.startTask).not.toHaveBeenCalled();
    expect(f.startGame).not.toHaveBeenCalled();
  });

  it("keeps an unanswered clarification held across a transport disconnect", async () => {
    const f = fixture();
    f.state.status = "running";
    f.state.active_task = { ...f.request.task, status: "waiting", clarification: { question: "Which doorway?" } };
    f.state.hold_reason = "effect_needs_reconciliation";
    f.loseTransport();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "task_already_recorded" });
    expect(f.resetDisconnectedTransport).not.toHaveBeenCalled();
  });

  it.each(["owner_pause", "owner_stop"])("preserves %s after a transport disconnect", async hold => {
    const f = fixture();
    f.state.status = hold === "owner_pause" ? "paused" : "stopped";
    f.state.hold_reason = hold;
    f.state.active_task = { ...f.request.task, status: "active" };
    f.state.native_actor_uuid = "actor:prepared";
    f.loseTransport();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "task_already_recorded" });
    expect(f.holdForTransportRecovery).not.toHaveBeenCalled();
    expect(f.resetDisconnectedTransport).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
  });

  it("starts a second task on the same actor after the mailbox and local sensor recover", async () => {
    const f = fixture(true);
    f.worldReady();
    await f.launcher.advance(f.request);
    f.state.native_actor_uuid = "actor:prepared";
    f.claimActor();
    await f.launcher.advance(f.request);
    f.connect();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "task_started" });
    f.state.active_task = { ...f.request.task, status: "cancelled" };
    f.state.revision++;

    const next = { ...f.request, task: { ...f.request.task,
      id: "task:follow-again", objective: "Follow me to the door" } };
    f.disconnect();
    f.setLocalSourceReady(false);
    f.setSourceReady(false);
    await expect(f.launcher.advance(next)).resolves.toMatchObject({
      status: "waiting_for_game_connection", task_id: next.task.id,
    });
    f.connect();
    f.setSourceReady(true);
    await expect(f.launcher.advance(next)).resolves.toMatchObject({
      status: "waiting_for_local_source", task_id: next.task.id,
    });
    expect(f.startTask).toHaveBeenCalledOnce();
    f.setLocalSourceReady(true);
    await expect(f.launcher.advance(next)).resolves.toMatchObject({
      status: "task_started", task_id: next.task.id,
    });
    await expect(f.launcher.advance(next)).resolves.toMatchObject({
      status: "task_already_recorded", task_id: next.task.id,
    });
    expect(f.startTask.mock.calls).toEqual([[f.request.task], [next.task]]);
    expect(f.resume).toHaveBeenCalledOnce();
    expect(f.stageInstall).toHaveBeenCalledOnce();
    expect(f.stageActor).toHaveBeenCalledOnce();
    expect(f.stageLocalSource).not.toHaveBeenCalled();
    expect(f.stageSource).not.toHaveBeenCalled();
    expect(f.stageWorld).not.toHaveBeenCalled();
    expect(f.startGame).not.toHaveBeenCalled();
  });

  it("holds a recorded actor through the claim deadline and starts once when it is current again", async () => {
    const f = fixture(false, false, 240_000);
    const advance = () => f.launcher.advance(f.request);
    await expect(advance()).resolves.toMatchObject({ status: "waiting_for_actor" });
    f.readInitialActor.mockRejectedValueOnce(
      new ResidentActorRevalidationError("source_binding_changed"));
    await expect(advance()).resolves.toMatchObject({
      status: "waiting_for_actor", actor_revalidation_issue: "source_binding_changed",
    });
    f.readInitialActor.mockRejectedValueOnce(new Error("resident_source_epoch_not_current"));
    await expect(advance()).resolves.toMatchObject({
      status: "waiting_for_actor", actor_revalidation_issue: "source_observation_pending",
    });
    f.readInitialActor.mockRejectedValueOnce(new Error("resident_source_room_not_current"));
    await expect(advance()).rejects.toThrow("resident_source_room_not_current");
    f.elapse(120_000);
    await expect(advance()).rejects.toMatchObject({
      code: "companion_resident_launch_claim_unconfirmed",
    });
    f.state.native_actor_uuid = "actor:prepared";
    await expect(advance()).rejects.toMatchObject({
      code: "companion_resident_actor_revalidation_unconfirmed",
    });
    f.readInitialActor.mockRejectedValueOnce(
      new ResidentActorRevalidationError("source_binding_changed"));
    await expect(advance()).rejects.toMatchObject({
      code: "resident_actor_revalidation_source_binding_changed",
    });
    f.claimActor();
    f.setActorHeartbeatStale(true);
    await expect(advance()).rejects.toMatchObject({ code: "resident_actor_heartbeat_stale" });
    expect(f.stageActor).toHaveBeenCalledOnce();
    expect(f.stageInstall).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
    f.setActorHeartbeatStale(false);
    await expect(advance()).resolves.toMatchObject({ status: "waiting_for_game_connection" });
    expect(f.readInitialActor).toHaveBeenCalled();
    f.connect();
    await expect(advance()).resolves.toMatchObject({ status: "task_started" });
    await expect(advance()).resolves.toMatchObject({ status: "task_already_recorded" });
    expect(f.stageActor).toHaveBeenCalledOnce();
    expect(f.stageInstall).toHaveBeenCalledOnce();
    expect(f.startTask).toHaveBeenCalledOnce();
  });

  it("does not convert an explicit owner pause into restart recovery", async () => {
    const f = fixture(true);
    f.state.active_task = { ...f.request.task, status: "active" };
    f.state.native_actor_uuid = "actor:prepared";
    f.state.hold_reason = "owner_pause";
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "task_already_recorded" });
    expect(f.stageActor).not.toHaveBeenCalled();
    expect(f.startGame).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
  });

  it.each([
    ["resident_source_epoch_not_current", "resident_source_epoch_not_current"],
    ["resident_movement_snapshot_not_current", "resident_movement_snapshot_not_current"],
    ["resident_task_association_not_current", "resident_task_association_not_current"],
    ["resident_player_release_source_changed", "resident_player_release_source_changed"],
    ["unexpected upstream detail", "companion_resident_revalidation_unavailable"],
  ])("classifies held-session revalidation without reissuing a ticket (%s)", async (message, code) => {
    const f = fixture();
    await f.launcher.advance(f.request);
    f.claimActor();
    await f.launcher.advance(f.request);
    f.connect();
    f.resume.mockRejectedValueOnce(new Error(message));
    await expect(f.launcher.advance(f.request)).rejects.toMatchObject({ code });
    expect(f.state.status).toBe("paused");
    expect(f.startTask).not.toHaveBeenCalled();
    await expect(f.launcher.advance(f.request)).resolves.toMatchObject({ status: "task_started" });
    expect(f.stageActor).toHaveBeenCalledOnce();
    expect(f.stageInstall).toHaveBeenCalledOnce();
  });

  it("restages only a positive source rejection and otherwise reports the exact denial", async () => {
    const f = fixture();
    const advance = () => f.launcher.advance(f.request);
    await expect(advance()).resolves.toMatchObject({ status: "waiting_for_actor" });
    expect(f.stageActor).toHaveBeenCalledOnce();
    f.rejectActor("resident_actor_claim_source_rejected", true);
    await expect(advance()).resolves.toMatchObject({ status: "waiting_for_actor" });
    expect(f.stageActor).toHaveBeenCalledTimes(2);
    f.rejectActor("resident_actor_claim_source_rejected", false);
    await expect(advance()).rejects.toMatchObject({ code: "resident_actor_claim_source_rejected" });
    expect(f.stageActor).toHaveBeenCalledTimes(2);
    expect(f.stageInstall).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
  });

  it.each([undefined, "actor:prepared"])("replaces one expired, unclaimed ticket for the same task (retained actor: %s)", async (actorUuid) => {
    const f = fixture(false, false, 300_000);
    f.state.native_actor_uuid = actorUuid;
    const advance = () => f.launcher.advance({ ...f.request, prepareOnly: true });
    await expect(advance()).resolves.toMatchObject({ status: "waiting_for_actor" });
    f.elapse(119_000);
    f.canReplaceExpiredUnclaimed.mockReturnValue(true);
    f.isActorInboxVacant.mockResolvedValueOnce(false);
    await expect(advance()).resolves.toMatchObject({
      status: "waiting_for_actor", actor_revalidation_issue: "prepare_inbox_busy",
    });
    expect(f.prepareActor).toHaveBeenCalledOnce();
    expect(f.stageActor).toHaveBeenCalledOnce();
    f.prepareActor.mockResolvedValueOnce({
      expiresAtMs: 240_000, claimCode: "replacement", recoveryActorId: actorUuid,
    });
    await expect(advance()).resolves.toMatchObject({ status: "waiting_for_actor" });
    expect(f.prepareActor).toHaveBeenLastCalledWith(120_000);
    expect(f.stageActor).toHaveBeenCalledTimes(2);
    expect(f.stageActor).toHaveBeenLastCalledWith(expect.objectContaining({
      claimCode: "replacement", recoveryActorId: actorUuid,
    }));
    expect(f.stageInstall).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();

    f.elapse(120_000);
    await expect(advance()).rejects.toMatchObject({
      code: actorUuid ? "companion_resident_actor_revalidation_unconfirmed"
        : "companion_resident_launch_claim_unconfirmed",
    });
    expect(f.stageActor).toHaveBeenCalledTimes(2);
  });

  it("continues the same task if the owner resumes the connected session in Agent Access", async () => {
    const f = fixture();
    await f.launcher.advance(f.request);
    f.claimActor();
    await f.launcher.advance(f.request);
    f.connect();
    await f.resume();

    await expect(f.launcher.advance({ ...f.request,
      task: { ...f.request.task, objective: "A different task" },
    })).rejects.toMatchObject({ code: "companion_resident_launch_task_conflict" });
    await expect(f.launcher.advance(f.request)).resolves.toMatchObject({ status: "task_started" });
    expect(f.resume).toHaveBeenCalledOnce();
    expect(f.startTask).toHaveBeenCalledExactlyOnceWith(f.request.task);
    expect(f.stageInstall).toHaveBeenCalledOnce();
  });

  it("rejects an externally changed session when the native bridge is still disconnected", async () => {
    const f = fixture();
    await f.launcher.advance(f.request);
    f.claimActor();
    await f.launcher.advance(f.request);
    await f.resume();

    await expect(f.launcher.advance(f.request))
      .rejects.toMatchObject({ code: "companion_resident_launch_task_conflict" });
    expect(f.startTask).not.toHaveBeenCalled();
    expect(f.stageInstall).toHaveBeenCalledOnce();
  });

  it("starts the reviewed client once and waits for the exact loaded world before pairing", async () => {
    const f = fixture(true);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_world" });
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_world" });
    expect(f.stageWorld).toHaveBeenCalledOnce();
    expect(f.startGame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      gameDirectory: "exact-game-dir",
    }));
    expect(f.stageActor).not.toHaveBeenCalled();
    expect(f.stageSource).not.toHaveBeenCalled();
    f.worldConfirmation();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_world_confirmation" });
    expect(f.stageWorld).toHaveBeenCalledOnce();
    expect(f.stageSource).not.toHaveBeenCalled();
    f.worldReady();
    f.setSourceReady(false);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_source" });
    expect(f.stageSource).toHaveBeenCalledOnce();
  });

  it("opens the reviewed client when its previous hosted observation is stale", async () => {
    const f = fixture(true);
    f.setSourceEvidenceError(new Error("companion_source_observation_stale"));
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_world" });
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_world" });
    expect(f.startGame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      gameDirectory: "exact-game-dir",
    }));
    expect(f.stageWorld).toHaveBeenCalledOnce();
    expect(f.stageSource).not.toHaveBeenCalled();
    expect(f.stageActor).not.toHaveBeenCalled();
  });

  it("recovers the same expired launch through an observation without launching again", async () => {
    const f = fixture(true, false, 3_600_000);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_world" });
    f.elapse(300_001);
    f.worldExpired();
    f.retryWorldObservation.mockImplementationOnce(async input => {
      input.recheckReview();
      f.worldPending();
      return 361_001;
    });
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_world" });
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_world" });
    expect(f.retryWorldObservation).toHaveBeenCalledOnce();
    expect(f.startGame).toHaveBeenCalledOnce();
    expect(f.stageSource).not.toHaveBeenCalled();
    expect(f.stageActor).not.toHaveBeenCalled();
    f.worldReady();
    f.setSourceReady(false);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_source" });
    expect(f.stageSource).toHaveBeenCalledOnce();
  });

  it("reports the absent world after an observation-only title check", async () => {
    const f = fixture(true);
    await f.launcher.advance(f.request);
    f.worldNotOpen();
    await expect(f.launcher.advance(f.request)).rejects.toThrow("companion_resident_world_load_unconfirmed");
    expect(f.startGame).toHaveBeenCalledOnce();
    expect(f.retryWorldObservation).not.toHaveBeenCalled();
    expect(f.stageActor).not.toHaveBeenCalled();
  });

  it("waits for the acknowledged warning after the original cold-start timer", async () => {
    const f = fixture(true, false, 3_600_000);
    await f.launcher.advance(f.request);
    f.elapse(310_000);
    f.worldConfirmation();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_world_confirmation" });
    expect(f.stageSource).not.toHaveBeenCalled();
    f.worldReady();
    f.setSourceReady(false);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_source" });
    expect(f.startGame).toHaveBeenCalledOnce();
    expect(f.stageWorld).toHaveBeenCalledOnce();
    expect(f.stageSource).toHaveBeenCalledOnce();
  });

  it("reports a cold hosted source denial before issuing a ticket and can retry the same task", async () => {
    const f = fixture(true);
    f.inspectHostedSource.mockRejectedValueOnce(new Error("room_source_remote_source_binding_forbidden_http_403"));
    await expect(f.launcher.advance(f.request)).rejects.toThrow(
      "room_source_remote_source_binding_forbidden_http_403",
    );
    expect(f.stageWorld).not.toHaveBeenCalled();
    expect(f.stageSource).not.toHaveBeenCalled();
    expect(f.startGame).not.toHaveBeenCalled();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_world" });
    expect(f.inspectHostedSource).toHaveBeenCalledTimes(2);
    expect(f.stageWorld).toHaveBeenCalledOnce();
  });

  it("rechecks the owner state after a cold hosted source preflight", async () => {
    const f = fixture(true);
    f.inspectHostedSource.mockImplementationOnce(async () => {
      f.state.status = "stopped";
      f.state.revision++;
    });
    await expect(f.launcher.advance(f.request)).rejects.toThrow("companion_resident_launch_interrupted");
    expect(f.stageWorld).not.toHaveBeenCalled();
    expect(f.startGame).not.toHaveBeenCalled();
  });

  it("holds when the client reports it has another world open", async () => {
    const f = fixture(true);
    await f.launcher.advance(f.request);
    f.differentWorld();
    await expect(f.launcher.advance(f.request))
      .rejects.toThrow("companion_resident_another_world_open");
    expect(f.startGame).toHaveBeenCalledOnce();
    expect(f.startTask).not.toHaveBeenCalled();
  });

  it("keeps the original world ticket pending after a launcher failure", async () => {
    const f = fixture(true);
    f.startGame.mockRejectedValueOnce(new Error("minecraft_launcher_play_control_not_found"));
    await f.launcher.advance(f.request);
    f.elapse(15_001);
    expect(await f.launcher.advance(f.request)).toMatchObject({
      status: "waiting_for_world", launcher_issue: "minecraft_launcher_play_control_not_found",
    });
    expect(f.startGame).toHaveBeenCalledOnce();
    expect(f.stageWorld).toHaveBeenCalledOnce();
    expect(f.stageActor).not.toHaveBeenCalled();
    f.worldReady();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_actor" });
  });

  it("stages the first ticket only after recovering the same memory-denied launch", async () => {
    const f = fixture(true, false, 3_600_000);
    f.startGame.mockRejectedValueOnce(new Error("minecraft_launch_memory_ceiling"));
    await f.launcher.advance(f.request);
    expect(await f.launcher.advance(f.request)).toMatchObject({
      status: "waiting_for_world", launcher_issue: "minecraft_launch_memory_ceiling",
    });
    expect(f.startGame).toHaveBeenCalledOnce();
    expect(f.stageWorld).not.toHaveBeenCalled();
    f.elapse(310_000);
    await f.launcher.advance(f.request);
    await f.launcher.advance(f.request);
    expect(f.startGame).toHaveBeenCalledTimes(2);
    expect(f.selectForLaunch).toHaveBeenCalledTimes(2);
    expect(f.stageWorld).toHaveBeenCalledOnce();
    expect(f.retryWorldObservation).not.toHaveBeenCalled();
    expect(f.stageActor).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
    f.worldReady();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_actor" });
  });

  it("keeps the world ticket lifetime available during a slow client startup", async () => {
    const f = fixture(true, false, 3_600_000);
    let started!: () => void;
    f.startGame.mockImplementationOnce(() => new Promise(resolve => { started = resolve; }));
    await f.launcher.advance(f.request);
    f.elapse(310_000);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_world" });
    expect(f.stageWorld).not.toHaveBeenCalled();
    started();
    await f.launcher.advance(f.request);
    expect(f.stageWorld).toHaveBeenCalledOnce();
    expect(f.startGame).toHaveBeenCalledOnce();
    expect(f.retryWorldObservation).not.toHaveBeenCalled();
  });

  it("does not retry a memory-denied launch after the owner stops the session", async () => {
    const f = fixture(true);
    f.startGame.mockRejectedValueOnce(new Error("minecraft_launch_memory_ceiling"));
    await f.launcher.advance(f.request);
    f.elapse(15_001);
    f.state.status = "stopped";
    f.state.revision++;
    await expect(f.launcher.advance(f.request)).rejects.toThrow("companion_resident_launch_interrupted");
    expect(f.selectForLaunch).toHaveBeenCalledOnce();
    expect(f.stageWorld).not.toHaveBeenCalled();
    expect(f.startGame).toHaveBeenCalledOnce();
  });

  it("never publishes a world instruction when a launcher reply arrives after Stop", async () => {
    const f = fixture(true);
    let started!: () => void;
    f.startGame.mockImplementationOnce(() => new Promise(resolve => { started = resolve; }));
    await f.launcher.advance(f.request);
    f.state.status = "stopped";
    f.state.revision++;
    started();
    await expect(f.launcher.advance(f.request)).rejects.toThrow("companion_resident_launch_interrupted");
    expect(f.stageWorld).not.toHaveBeenCalled();
  });

  it("fails a late world claim without exposing an arbitrary launcher error", async () => {
    const f = fixture(true);
    f.startGame.mockRejectedValueOnce(new Error("launcher stderr containing private details"));
    await f.launcher.advance(f.request);
    f.worldExpired();
    await expect(f.launcher.advance(f.request))
      .rejects.toThrow("companion_resident_minecraft_launch_failed");
    expect(f.stageWorld).toHaveBeenCalledOnce();
    expect(f.stageActor).not.toHaveBeenCalled();
  });

  it("stages a missing read-only source once and waits for evidence before preparing the actor", async () => {
    const f = fixture();
    f.setSourceReady(false);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_source" });
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_source" });
    expect(f.stageSource).toHaveBeenCalledTimes(1);
    expect(f.stageActor).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
    f.setSourceReady(true);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_actor" });
    expect(f.stageActor).toHaveBeenCalledTimes(1);
  });

  it("returns a preflight refusal without marking the source as staged", async () => {
    const f = fixture();
    f.setSourceReady(false);
    f.stageSource.mockRejectedValueOnce(new Error("room_source_remote_source_binding_forbidden_http_403"));
    await expect(f.launcher.advance(f.request))
      .rejects.toThrow("room_source_remote_source_binding_forbidden_http_403");
    expect(f.stageActor).not.toHaveBeenCalled();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_source" });
    expect(f.stageSource).toHaveBeenCalledTimes(2);
  });

  it("does not reissue a source after an uncertain staging outcome", async () => {
    const f = fixture();
    f.setSourceReady(false);
    f.stageSource.mockImplementationOnce(async ({ beforeStage }) => {
      beforeStage();
      throw new Error("room_source_transport_failed");
    });
    await expect(f.launcher.advance(f.request)).rejects.toThrow("room_source_transport_failed");
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_source" });
    expect(f.stageSource).toHaveBeenCalledOnce();
    expect(f.stageActor).not.toHaveBeenCalled();
  });

  it("waits for local terrain sensing before dispatching a resident task", async () => {
    const f = fixture();
    f.setLocalSourceReady(false);
    f.connect();
    expect(await f.launcher.advance(f.request)).toMatchObject({
      status: "waiting_for_local_source",
    });
    expect(await f.launcher.advance(f.request)).toMatchObject({
      status: "waiting_for_local_source",
    });
    expect(f.stageLocalSource).toHaveBeenCalledOnce();
    expect(f.startTask).not.toHaveBeenCalled();
    f.setLocalSourceReady(true);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "task_started" });
    expect(f.startTask).toHaveBeenCalledOnce();
  });

  it.each([
    new Error("resident_source_epoch_not_current"),
    new NativeRoomConnectionError("companion_source_observation_stale"),
  ])("waits after local pairing for fresh hosted evidence (%s)", async (error) => {
    const f = fixture();
    f.setLocalSourceReady(false);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_local_source" });
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_local_source" });
    expect(f.stageLocalSource).toHaveBeenCalledOnce();
    expect(f.stageActor).not.toHaveBeenCalled();

    f.setLocalSourceReady(true);
    f.setSourceEvidenceError(error);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_source" });
    expect(f.stageSource).not.toHaveBeenCalled();
    expect(f.stageActor).not.toHaveBeenCalled();
    f.setSourceEvidenceError(null);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_actor" });
    f.claimActor();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_game_connection" });
    f.connect();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "task_started" });
    expect(f.stageActor).toHaveBeenCalledOnce();
    expect(f.stageInstall).toHaveBeenCalledOnce();
  });

  it("holds a connected actor without replacing its pending native claim if local sensing disappears", async () => {
    const f = fixture();
    await f.launcher.advance(f.request);
    f.claimActor();
    await f.launcher.advance(f.request);
    f.connect();
    f.setLocalSourceReady(false);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_local_source" });
    expect(f.stageLocalSource).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
    f.setLocalSourceReady(true);
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "task_started" });
    expect(f.stageInstall).toHaveBeenCalledOnce();
  });

  it("brings up the reviewed command connector before preparing the actor", async () => {
    const f = fixture(false, true);
    expect(await f.launcher.advance(f.request)).toMatchObject({
      status: "waiting_for_command_connector",
    });
    expect(await f.launcher.advance(f.request)).toMatchObject({
      status: "waiting_for_command_connector",
    });
    expect(f.prepareCommand.mock.calls.map(([input]) => input.canStage)).toEqual([true, false]);
    expect(f.stageActor).not.toHaveBeenCalled();
    f.commandReady();
    expect(await f.launcher.advance(f.request)).toMatchObject({ status: "waiting_for_actor" });
    expect(f.stageActor).toHaveBeenCalledOnce();
  });

  it("keeps the exact build reference across repeated startup calls", async () => {
    const f = fixture(false, true);
    const cell = { x: 3, y: 64, z: 5, block: "minecraft:cobblestone" };
    const reference = { reference_sha256: `sha256:${"a".repeat(64)}`, cells: [cell] };
    const request = { ...f.request, task: { ...f.request.task,
      objective: "Build the surveyed reference",
      build_reference: reference } };
    await expect(f.launcher.advance(request)).resolves.toMatchObject({
      status: "waiting_for_command_connector",
    });
    await expect(f.launcher.advance({ ...request, task: { ...request.task,
      build_reference: { ...reference, cells: [{ ...cell, z: 6 }] } },
    })).rejects.toMatchObject({ code: "companion_resident_launch_task_conflict" });
    await expect(f.launcher.advance(request)).resolves.toMatchObject({
      status: "waiting_for_command_connector",
    });
    expect(f.startTask).not.toHaveBeenCalled();
  });

  it("starts exact direct Follow without a reviewed Responses scope", async () => {
    const f = fixture(false, false, 120_000, false, false);
    f.connect();
    const task = { ...f.request.task, objective: "Spike, follow me." };
    await expect(f.launcher.advance({ ...f.request, task })).resolves.toMatchObject({
      status: "task_started", task_id: task.id,
    });
    expect(f.startTask).toHaveBeenCalledWith(task);
    expect(f.ensureAllowance).not.toHaveBeenCalled();
  });

  it.each([null, "completed", "cancelled"] as const)(
    "reattaches the exact saved Spike before starting a new Follow after %s", async previousStatus => {
      const f = fixture(false, false, 120_000, false, false);
      f.state.hold_reason = "restart_revalidation_required";
      f.state.native_actor_uuid = "actor:prepared";
      if (previousStatus) f.state.active_task = {
        ...f.request.task, id: "task:previous", status: previousStatus,
      };
      const task = { ...f.request.task, id: "task:direct-follow", objective: "Follow me" };
      const request = { ...f.request, task };
      await expect(f.launcher.advance(request)).resolves.toMatchObject({ status: "waiting_for_actor" });
      f.claimActor();
      await expect(f.launcher.advance(request)).resolves.toMatchObject({ status: "waiting_for_game_connection" });
      expect(f.prepareInstall).toHaveBeenCalledWith({ reusePreparedSource: false });
      f.connect();
      await expect(f.launcher.advance(request)).resolves.toMatchObject({ status: "task_started", task_id: task.id });
      expect(f.resume).toHaveBeenCalledOnce();
      expect(f.startTask).toHaveBeenCalledWith(task);
      expect(f.ensureAllowance).not.toHaveBeenCalled();
    });

  it("holds an explicitly paused idle actor when a new Follow is requested", async () => {
    const f = fixture();
    f.state.hold_reason = "owner_pause";
    f.state.native_actor_uuid = "actor:prepared";
    const task = { ...f.request.task, objective: "Follow me" };
    await expect(f.launcher.advance({ ...f.request, task }))
      .rejects.toThrow("companion_resident_launch_interrupted");
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
    expect(f.stageActor).not.toHaveBeenCalled();
  });

  it("blocks a planning task before staging anything under a native-only review", async () => {
    const f = fixture(true, false, 120_000, false, false);
    await expect(f.launcher.advance(f.request)).rejects.toThrow("setup_contract_companion_responses_scope_required");
    expect(f.startGame).not.toHaveBeenCalled();
    expect(f.stageSource).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
    expect(f.ensureAllowance).not.toHaveBeenCalled();
  });

  it("does not stage a ticket if Stop occurs during allowance activation", async () => {
    const f = fixture();
    f.ensureAllowance.mockImplementationOnce(async () => {
      f.state.status = "stopped";
      f.state.revision++;
    });
    await expect(f.launcher.advance(f.request))
      .rejects.toThrow("companion_resident_launch_interrupted");
    expect(f.stageActor).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
  });

  it("rejects a revoked review before starting an already connected actor", async () => {
    const f = fixture();
    f.connect();
    f.ensureAllowance.mockImplementationOnce(async () => f.revoke());
    await expect(f.launcher.advance(f.request)).rejects.toThrow("revoked");
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.startTask).not.toHaveBeenCalled();
  });
});
