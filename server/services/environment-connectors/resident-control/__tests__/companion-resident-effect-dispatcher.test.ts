import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SetupContractStore } from "../../../local-supervisor/setup-contract-store";
import { CompanionResidentSession, type CompanionResidentCurrentFacts } from
  "../companion-resident-session";
import { CompanionResidentEffectLedger } from "../companion-resident-effect-ledger";
import { CompanionResidentEffectDispatcher } from
  "../companion-resident-effect-dispatcher";

type DispatchInput = Parameters<CompanionResidentEffectDispatcher["dispatch"]>[0];
type ResidentRequest = ConstructorParameters<typeof CompanionResidentEffectDispatcher>[3];

const now = new Date("2026-11-11T12:00:00.000Z");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0))
  rmSync(dir, { recursive: true, force: true }); });
function fixture(readLiveOverride?: () => Promise<CompanionResidentCurrentFacts>) {
  const dir = mkdtempSync(path.join(tmpdir(), "resident-dispatch-"));
  dirs.push(dir);
  const identity = { profileRef: "profile:one", accountSessionId: "session:one",
    nativeSessionCreatedAt: now.toISOString(), deviceRef: "device:one",
    executableSha256: "a".repeat(64), packageSha256: "b".repeat(64),
    mcpClientRef: "client:one", continuationRef: "task:one",
    supervisorClientSessionRef: "supervisor:one",
    supervisorAccountSessionId: "supervisor-session:one" };
  const scope: ResidentRequest["scope"] = { branch: "companion_resident_session",
    hosted_room_ref: "shared_realtime_room:79989989-5afb-4d92-9b27-01eb217992ac",
    local_room_ref: "shared_realtime_room:3577b91c-ee9a-44cd-a363-f58ad3b87dac",
    environment_binding_ref: "environment:one", world_ref: "world:one",
    companion_ref: "companion:one", incarnation_ref: "incarnation:one",
    owner_player_ref: "player:one", capabilities: ["native_place"],
    protected_box: { min: { x: -2, y: 63, z: -2 },
      max: { x: 2, y: 68, z: 2 } },
    duration_seconds: 3_600 as const, player_control_enabled: false as const,
    force_load_enabled: false as const };
  const store = new SetupContractStore(() => now.getTime());
  const proposal = store.propose({ identity, intent: {
    schema: "helix.setup_contract_intent.v1",
    request_id: "e45e34b9-c425-4fc2-946f-b2dd71ee83d0",
    declared_task_summary: "Resident companion session",
    requested_lease_seconds: 3_600, scopes: [scope] } });
  const owner = { profileRef: identity.profileRef,
    accountSessionId: identity.accountSessionId, deviceRef: identity.deviceRef,
    executableSha256: identity.executableSha256,
    packageSha256: identity.packageSha256 };
  store.approveOwner({ requestId: proposal.intent.request_id, owner,
    expectedRevision: proposal.reviewRevision });
  const request = { requestId: proposal.intent.request_id, identity, scope };
  const session = CompanionResidentSession.createReviewed(dir,
    request, store, now);
  const facts = { sessionId: session.inspect().session_id,
    worldId: "world:one", companionId: "companion:one",
    incarnationId: "incarnation:one",
    ownerReviewRef: session.inspect().owner_review_ref,
    capabilities: ["native_place"] as const,
    hostedRoomRef: scope.hosted_room_ref, localRoomRef: scope.local_room_ref,
    environmentBindingRef: "environment:one", sourceCurrent: true,
    ownerPlayerRef: "player:one", authorityCurrent: true,
    worldLoaded: true, playerSafe: true, manualOverrideInactive: true };
  session.resumeReviewed(request, store, facts, now);
  session.startTask({ id: "task:build", objective: "Build nearby",
    profile: "construction" }, now);
  const ledger = new CompanionResidentEffectLedger(dir,
    session.inspect().session_id, "task:build", 1);
  const readLive = readLiveOverride ?? (async () => facts);
  const dispatcher = new CompanionResidentEffectDispatcher(session,
    ledger, store, request, readLive, () => now);
  return { session, ledger, store, request, owner, facts, dispatcher };
}
const input = (token: DispatchInput["token"],
  execute: DispatchInput["execute"] = vi.fn(async () => ({ outcome: "measured_success" as const,
    evidenceRef: "evidence:block" }))): DispatchInput => ({ token,
  effectKey: "wall:block:one", capability: "native_place" as const,
  payloadHash: `sha256:${"a".repeat(64)}`, execute });

describe("resident effect dispatch boundary", () => {
  it("does not enter the executor after Stop wins an asynchronous world read", async () => {
    let release!: (value: any) => void;
    const pending = new Promise<any>(resolve => { release = resolve; });
    const f = fixture(() => pending);
    const execute = vi.fn(async () => ({ outcome: "measured_success" as const,
      evidenceRef: "evidence:block" }));
    const operation = f.dispatcher.dispatch(input(
      f.session.captureTaskToken(now), execute));
    f.session.stop();
    release(f.facts);
    await expect(operation).rejects.toThrow("resident_effect_world_not_current");
    expect(execute).not.toHaveBeenCalled();
    expect(f.ledger.inspect("wall:block:one")).toBeNull();
  });

  it("does not pause a newer task for an old task's late read failure", async () => {
    let rejectRead!: (error: Error) => void;
    const pending = new Promise<any>((_resolve, reject) => {
      rejectRead = reject;
    });
    const f = fixture(() => pending);
    const operation = f.dispatcher.dispatch(input(
      f.session.captureTaskToken(now)));
    f.session.settleTask("completed", now);
    f.session.markTaskHandoffHeld();
    f.session.startTask({ id: "task:next", objective: "Build more",
      profile: "construction" }, now);
    rejectRead(new Error("source_offline"));
    await expect(operation).rejects.toThrow(
      "resident_effect_live_facts_unavailable");
    expect(f.session.inspect()).toMatchObject({ status: "running",
      active_task: { id: "task:next" } });
  });

  it("records one measured effect and refuses a duplicate dispatch", async () => {
    const f = fixture();
    const execute = vi.fn(async () => ({ outcome: "measured_success" as const,
      evidenceRef: "evidence:block" }));
    const request = input(f.session.captureTaskToken(now), execute);
    expect((await f.dispatcher.dispatch(request)).status).toBe("settled");
    expect((await f.dispatcher.dispatch(request)).status).toBe("already_recorded");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("reconciles an uncertain effect before allowing an absent retry", async () => {
    const f = fixture();
    const execute = vi.fn().mockResolvedValueOnce({ outcome: "uncertain",
      evidenceRef: null }).mockResolvedValueOnce({
      outcome: "measured_success", evidenceRef: "evidence:retry" });
    const request = input(f.session.captureTaskToken(now), execute);
    await f.dispatcher.dispatch(request);
    expect((await f.dispatcher.dispatch(request)).status).toBe("already_recorded");
    expect(execute).toHaveBeenCalledTimes(1);
    const measured = vi.fn(async () => ({ present: false,
      evidenceRef: "evidence:absent" }));
    const reconciled = await f.dispatcher.reconcile({
      token: request.token, effectKey: request.effectKey, measure: measured });
    expect(reconciled.result?.outcome).toBe("reconciled_absent");
    expect(measured).toHaveBeenCalledWith(
      reconciled.intent.effect_id, expect.any(AbortSignal));
    expect((await f.dispatcher.dispatch(request)).status).toBe("settled");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(f.ledger.inspect(request.effectKey)?.result?.outcome)
      .toBe("measured_success");
  });

  it("holds an uncertain effect when Stop wins the fresh measurement", async () => {
    const f = fixture();
    const request = input(f.session.captureTaskToken(now),
      vi.fn(async () => ({ outcome: "uncertain" as const,
        evidenceRef: null })));
    await f.dispatcher.dispatch(request);
    let finish!: (value: { present: boolean; evidenceRef: string }) => void;
    const measurement = new Promise<{ present: boolean;
      evidenceRef: string }>(resolve => { finish = resolve; });
    const measure = vi.fn(() => measurement);
    const pending = f.dispatcher.reconcile({ token: request.token,
      effectKey: request.effectKey, measure });
    await vi.waitFor(() => expect(measure).toHaveBeenCalledTimes(1));
    f.session.stop();
    finish({ present: false, evidenceRef: "evidence:late" });
    await expect(pending).rejects.toThrow();
    expect(f.ledger.inspect(request.effectKey)?.result?.outcome)
      .toBe("uncertain");
  });

  it("does not repeat an effect measured present after a lost receipt", async () => {
    const f = fixture();
    const execute = vi.fn(async () => ({ outcome: "uncertain" as const,
      evidenceRef: null }));
    const request = input(f.session.captureTaskToken(now), execute);
    await f.dispatcher.dispatch(request);
    const reconciled = await f.dispatcher.reconcile({
      token: request.token, effectKey: request.effectKey,
      measure: async () => ({ present: true,
        evidenceRef: "evidence:measured-block" }) });
    expect(reconciled.result?.outcome).toBe("reconciled_success");
    expect((await f.dispatcher.dispatch(request)).status).toBe("already_recorded");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("signals direct Stop to an executing host and marks its late receipt stale", async () => {
    const f = fixture();
    let finish!: (value: { outcome: "measured_success";
      evidenceRef: string }) => void;
    const result = new Promise<{ outcome: "measured_success";
      evidenceRef: string }>(resolve => { finish = resolve; });
    let activeSignal: AbortSignal | undefined;
    const operation = f.dispatcher.dispatch(input(
      f.session.captureTaskToken(now), async (_id, signal) => {
        activeSignal = signal;
        return result;
      }));
    await vi.waitFor(() => expect(activeSignal).toBeDefined());
    f.session.stop();
    expect(activeSignal?.aborted).toBe(true);
    finish({ outcome: "measured_success", evidenceRef: "evidence:late" });
    const settled = await operation;
    expect(settled).toMatchObject({ status: "settled", stale: true,
      entry: { result: { outcome: "measured_success",
        evidence_ref: "evidence:late" } } });
  });

  it.each(["worldId", "companionId", "incarnationId"] as const)(
    "does not execute or journal an effect when the live %s changes", async field => {
      const f = fixture();
      const token = f.session.captureTaskToken(now);
      f.facts[field] = "different-live-target";
      const execute = vi.fn(async () => ({
        outcome: "measured_success" as const, evidenceRef: "evidence:unexpected",
      }));
      await expect(f.dispatcher.dispatch(input(token, execute)))
        .rejects.toThrow("resident_effect_world_not_current");
      expect(execute).not.toHaveBeenCalled();
      expect(f.ledger.inspect("wall:block:one")).toBeNull();
      expect(f.session.inspect()).toMatchObject({
        status: "paused", hold_reason: "live_world_or_authority_not_current",
      });
    },
  );

  it("holds after owner revocation or a stale live source", async () => {
    const f = fixture();
    const execute = vi.fn(async () => ({ outcome: "measured_success" as const,
      evidenceRef: "evidence:block" }));
    f.store.revokeOwner({ requestId: f.request.requestId, owner: f.owner });
    await expect(f.dispatcher.dispatch(input(
      f.session.captureTaskToken(now), execute))).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    expect(f.session.inspect()).toMatchObject({ status: "paused",
      hold_reason: "owner_review_not_current" });
    const stale = fixture();
    const staleDispatcher = new CompanionResidentEffectDispatcher(
      stale.session, stale.ledger, stale.store, stale.request,
      async () => ({ ...stale.facts, sourceCurrent: false }), () => now);
    await expect(staleDispatcher.dispatch(input(
      stale.session.captureTaskToken(now), execute)))
      .rejects.toThrow("resident_effect_world_not_current");
    expect(execute).not.toHaveBeenCalled();
    expect(stale.session.inspect()).toMatchObject({ status: "paused",
      hold_reason: "live_world_or_authority_not_current" });
  });
});
