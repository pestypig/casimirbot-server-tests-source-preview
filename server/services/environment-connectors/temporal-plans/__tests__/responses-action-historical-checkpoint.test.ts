import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as database from "../../../helix-ask/realtime-room/room-store/database";
import { environmentConnectorSha256 } from "../../catalog";
import { buildHelixEnvironmentTemporalPlan,
  helixEnvironmentTimeSha256 } from "@shared/helix-environment-time";
import { HELIX_ENVIRONMENT_ACTION_CHOICE_SCHEMA,
  verifiedHelixEnvironmentActionChoiceSourceSchema } from
  "@shared/helix-environment-action-choice";
import { HELIX_ENVIRONMENT_ACTION_RESULT_SCHEMA,
  helixEnvironmentActionResultSchema } from "@shared/helix-environment-action";
import { readHistoricalResponsesCheckpoint } from
  "../responses-action-historical-checkpoint";
import { readStoredResponsesCausalOutcomeReentry,
  readStoredResponsesOutcomeReentry } from
  "../responses-action-outcome-reentry";
import { readStoredResponsesProgressFeedback } from
  "../responses-action-stored-progress";
import { parseResponsesDecisionSnapshot,
  responsesActionDecisionIdempotencyKey } from
  "../responses-action-decision-snapshot";
import { invokeResponsesActionActor } from "../responses-action-actor";
import { admitResponsesActionChoice } from "../responses-action-admission";
import { readProtectedResponsesDecisionSource } from
  "../responses-action-decision-source";
import { reconcileStoredResponsesActionResult } from
  "../responses-action-result-reconcile";
import { reconcileResidentResponsesActionResult } from
  "../responses-action-resident-result";
import { readEnvironmentActionObservation } from
  "../../actions/action-broker";

const compiled = JSON.parse(readFileSync(
  "minecraft/helix-fabric-player-agent/src/test/resources/compiled-rolling-walk.json", "utf8"));
const residentPlan = compiled.source;
const { plan_hash: _residentHash, ...childDraft } = residentPlan;
const plan = buildHelixEnvironmentTemporalPlan({ ...childDraft,
  plan_id: "plan:child", previous_plan_id: residentPlan.plan_id,
  previous_plan_hash: residentPlan.plan_hash,
  identity: { ...residentPlan.identity,
    observation_revision: residentPlan.identity.observation_revision + 1 },
  clocks: { ...residentPlan.clocks,
    environment: { ...residentPlan.clocks.environment, sequence: 2 } } });
const compilationBody = { ...compiled.artifact,
  source_plan_id: plan.plan_id, source_plan_hash: plan.plan_hash,
  arguments: { ...compiled.artifact.arguments, sequence_id: plan.plan_id } };
const { compilation_hash: _compilationHash, ...compilationContent } = compilationBody;
const compilation = { ...compilationContent,
  compilation_hash: helixEnvironmentTimeSha256(compilationContent) };
const at = "2026-09-06T00:00:00.000Z";
const settlement = { checkpoint_id: "checkpoint:compiled-walk",
  node_id: "settled", tick_index: 12, monotonic_elapsed_ns: 600 };
const measurements = { sequence_id: compilation.arguments.sequence_id,
  checkpoint_settlements: [settlement] };
const clock = { schema: "helix.environment_clock_snapshot.v1",
  clock_id: "clock:one", clock_kind: "minecraft_game_tick",
  tick_rate_hz: 20, tick_index: 14, world_tick_index: 200,
  synchronization: "client_local", observed_at: at,
  monotonic: { origin_id: plan.clocks.monotonic.origin_id, elapsed_ms: 1_600 } };
const root = () => ({ action_request_id: "request:root",
  workflow_id: "workflow:one", run_id: "run:one", room_id: "room:one",
  world_id: "world:one", environment_binding_id: plan.identity.environment_id,
  source_id: plan.identity.source_id, subject_binding_id: plan.identity.subject_id,
  action_authority_id: plan.identity.authority_id, temporal_plan: residentPlan });
const lineage = () => ({ source_plan: plan, compilation_artifact: compilation,
  resident_action_request_id: "request:root", reasoning_binding_id: "binding:one",
  reasoning_binding_epoch: 2, client_continuation_ref: "task:one",
  admitted_at: "2026-09-05T23:59:59.000Z", request_payload: root() });
const environmentEvent = () => ({ schema: "helix.environment_event.v1",
  event_id: "event:measured", sequence: 41, event_type: "workflow.progress",
  domain: "minecraft", domain_adapter: plan.adapter_id,
  room_id: "room:one", world_id: "world:one",
  source_id: plan.identity.source_id,
  producer_epoch_ref: plan.identity.producer_epoch,
  producer_plane: "player_embodiment", subject_ref: plan.identity.subject_id,
  workflow_ref: "workflow:one", summary: "Checkpoint measured",
  attributes: { clock, action_event_ref: "event:action",
    active_workflow: { workflow_ref: "workflow:one", workflow_state: "running",
      manual_override_detected: false }, workflow_measurements: measurements },
  evidence_refs: [], occurred_at: at, observed_at: at, provenance: "measured",
  raw_event_included: false,
  content_role: "environment_event_not_assistant_answer",
  answer_authority: false, assistant_answer: false, terminal_eligible: false,
  raw_content_included: false });
const actionEvent = () => ({ schema: "helix.environment_action.workflow_event.v1",
  event_id: "event:action", action_request_id: "request:root",
  workflow_id: "workflow:one", sequence: 7, event_type: "workflow.progress",
  workflow_state: "running", progress_fraction: 0.5,
  summary: "Checkpoint measured", control_engine: "native_fabric", clock,
  measurements, evidence_refs: [], manual_override_detected: false,
  controls_released: false, created_at: at,
  content_role: "environment_action_event_not_assistant_answer",
  answer_authority: false, assistant_answer: false, terminal_eligible: false,
  raw_content_included: false });
const hash = (char: string) => `sha256:${char.repeat(64)}`;
const link = { decision_id: "decision:one", choice_source_hash: hash("a"),
  choice_id: "advance:one", reasoning_binding_id: "binding:one", binding_epoch: 2,
  run_id: "run:one", checkpoint_event_id: "event:prior",
  plan_id: plan.plan_id as string, plan_hash: plan.plan_hash as string,
  action_request_id: "request:child" };
const binding = { profileRef: "profile:one", authenticatedMcpClientRef: "client:one",
  clientSessionRef: "session:one", clientContinuationRef: "task:one",
  bindingId: "binding:one", bindingEpoch: 2, helixConversationId: "chat:one",
  missionId: null, runId: "run:one" };
const decisionSource = verifiedHelixEnvironmentActionChoiceSourceSchema.parse({
  context: { run_id: "run:one", reasoning_binding_id: "binding:one",
    binding_epoch: 2, environment_id: plan.identity.environment_id,
    source_id: plan.identity.source_id, subject_id: plan.identity.subject_id,
    goal_id: plan.identity.goal_id, goal_revision: plan.identity.goal_revision,
    predecessor_plan_id: residentPlan.plan_id,
    predecessor_plan_hash: residentPlan.plan_hash,
    checkpoint_id: "checkpoint:prior", checkpoint_event_id: "event:prior",
    checkpoint_event_hash: hash("b"), observation_ref: "observation:prior",
    observation_revision: plan.identity.observation_revision,
    affordance_revision: plan.identity.affordance_revision,
    producer_epoch: plan.identity.producer_epoch,
    authority_id: plan.identity.authority_id,
    authority_revision: plan.identity.authority_revision,
    monotonic_origin_id: plan.clocks.monotonic.origin_id,
    current_unit: 2, current_monotonic_ms: 1_000,
    maximum_proposal_horizon_units: 20,
    maximum_proposal_lifetime_ms: 1_000,
    interruption_pending: false },
  observation_summary: "clear route before the short walk",
  candidates: [{ candidate_id: "advance:one", plan_id: plan.plan_id,
    plan_hash: plan.plan_hash, action_code: "walk_to_waypoint",
    target_ref: "waypoint:one", estimated_units: 12 }],
});

const causalLink = { ...link, choice_id: "advance:one",
  choice_source_hash: helixEnvironmentTimeSha256({
    observation_summary: decisionSource.observation_summary,
    candidates: decisionSource.candidates }) };
const { current_unit: _unit, current_monotonic_ms: _monotonic,
  maximum_proposal_horizon_units: _horizon,
  maximum_proposal_lifetime_ms: _lifetime,
  interruption_pending: _interruption, ...proposalContext } = decisionSource.context;
const decisionSnapshot = parseResponsesDecisionSnapshot({ source: decisionSource,
  proposal: { schema: HELIX_ENVIRONMENT_ACTION_CHOICE_SCHEMA,
    decision_id: causalLink.decision_id, context: proposalContext,
    choice_source_hash: causalLink.choice_source_hash,
    choice_id: causalLink.choice_id, plan_id: plan.plan_id,
    plan_hash: plan.plan_hash, action_code: "walk_to_waypoint",
    target_ref: "waypoint:one", proposed_at_unit: 2, expires_at_unit: 14,
    proposed_at_monotonic_ms: 1_000, expires_at_monotonic_ms: 1_400,
    rationale_code: "route_clear", execution_authority: false,
    answer_authority: false, terminal_eligible: false } });
const decisionRow = () => {
  if (!decisionSnapshot) throw new Error("decision snapshot fixture invalid");
  return { plan_id: plan.plan_id, plan_hash: plan.plan_hash,
    reasoning_binding_id: binding.bindingId,
    reasoning_binding_epoch: binding.bindingEpoch,
    client_continuation_ref: binding.clientContinuationRef,
    checkpoint_association: { event_id: "event:prior", event_hash: hash("b"),
      checkpoint_id: "checkpoint:prior", plan_id: residentPlan.plan_id,
      plan_hash: residentPlan.plan_hash },
    responses_decision_snapshot: decisionSnapshot.snapshot,
    responses_decision_snapshot_hash: decisionSnapshot.hash,
    request_payload: { action_request_id: causalLink.action_request_id,
      provider_execution_id: causalLink.decision_id, run_id: causalLink.run_id,
      idempotency_key: responsesActionDecisionIdempotencyKey({
        decisionId: causalLink.decision_id, bindingId: binding.bindingId,
        bindingEpoch: binding.bindingEpoch }), temporal_plan: plan,
      environment_binding_id: plan.identity.environment_id,
      source_id: plan.identity.source_id,
      subject_binding_id: plan.identity.subject_id,
      action_authority_id: plan.identity.authority_id } };
};
const terminalResult = () => ({ status: "reconciled" as const,
  decision_id: causalLink.decision_id,
  action_request_id: causalLink.action_request_id,
  resident_action_request_id: "request:root",
  action_execution_ref: "execution:one", workflow_ref: "workflow:one",
  evidence_ref: "evidence:terminal", observed_at: "2026-09-06T00:00:01.000Z",
  progress_observation_refs: ["event:action"], outcome: "failed" as const,
  player_motion_performed: true, controls_released: true as const,
  native_result_verified: true as const, goal_progress_verified: false as const,
  automatic_retry_allowed: false as const });
const rootResultPayload = helixEnvironmentActionResultSchema.parse({
  schema: HELIX_ENVIRONMENT_ACTION_RESULT_SCHEMA,
  action_request_id: "request:root", workflow_id: "workflow:one",
  action_execution_id: "execution:one", capability_id: "sequence.execute",
  capability_version: 1, action_kind: "execute_sequence", outcome: "failed",
  summary: "A measured obstacle ended this short maneuver.",
  control_engine: "native_fabric", started_at: "2026-09-05T23:59:59.000Z",
  completed_at: "2026-09-06T00:00:01.000Z",
  progress_event_refs: ["event:action"], evidence_refs: [],
  postconditions: [{ condition_id: "postcondition:route",
    condition_kind: "minecraft.player.position_within_radius", required: true,
    status: "not_satisfied", summary: "The route was blocked.",
    evidence_refs: [], checked_at: "2026-09-06T00:00:01.000Z" }],
  side_effects_performed: true, player_motion_performed: true,
  player_interaction_performed: false, inventory_mutation_performed: false,
  world_mutation_performed: false, manual_override_detected: false,
  controls_released: true, host_access_performed: false,
  automatic_replay_performed: false, model_invoked: false,
  assistant_answer: false, raw_content_included: false,
});
const rootStoredRow = () => ({ action_request_id: "request:root",
  workflow_id: "workflow:one", result_payload: rootResultPayload,
  result_hash: environmentConnectorSha256(rootResultPayload),
  received_at: "2026-09-06T00:00:01.000Z", provenance_valid: true,
  eligible_for_current_turn_reentry: true });
const childLineageRow = () => ({
  action_request_id: "request:child", resident_action_request_id: "request:root",
  plan_id: plan.plan_id, plan_hash: plan.plan_hash,
  reasoning_binding_id: binding.bindingId,
  reasoning_binding_epoch: binding.bindingEpoch,
  client_continuation_ref: binding.clientContinuationRef,
  admitted_at: "2026-09-05T23:59:59.000Z",
  source_plan: plan, compilation_artifact: compilation,
  compilation_hash: compilation.compilation_hash,
  run_id: "run:one", resident_run_id: "run:one",
  resident_workflow_id: "workflow:one",
  child_environment_binding_id: plan.identity.environment_id,
  resident_environment_binding_id: plan.identity.environment_id,
  child_source_id: plan.identity.source_id,
  resident_source_id: plan.identity.source_id,
  child_subject_binding_id: plan.identity.subject_id,
  resident_subject_binding_id: plan.identity.subject_id,
  child_action_authority_id: plan.identity.authority_id,
  resident_action_authority_id: plan.identity.authority_id,
  recorded_status: "failed", resident_recorded_status: "failed",
});
afterEach(() => vi.restoreAllMocks());

const run = async (overrides: { row?: ReturnType<typeof lineage> | null;
  event?: ReturnType<typeof environmentEvent> | null;
  action?: ReturnType<typeof actionEvent> | null;
  eventHash?: string; actionHash?: string;
  actionEpoch?: string; link?: typeof link; binding?: typeof binding;
  verify?: () => Promise<unknown>; signal?: AbortSignal;
  nowMs?: number } = {}) => {
  const event = overrides.event === undefined ? environmentEvent() : overrides.event;
  const action = overrides.action === undefined ? actionEvent() : overrides.action;
  const readers = {
    readLineage: vi.fn(async () => overrides.row === undefined ? lineage() : overrides.row),
    readEnvironmentEvent: vi.fn(async () => event && ({ event_id: event.event_id,
      event_payload: event, event_hash: overrides.eventHash ?? environmentConnectorSha256(event) })),
    readActionEvent: vi.fn(async () => action && ({ event_id: action.event_id,
      event_payload: action, event_hash: overrides.actionHash ?? environmentConnectorSha256(action),
      producer_epoch_ref: overrides.actionEpoch ?? plan.identity.producer_epoch })),
  };
  const verifier = { verifyTaskAssociation: vi.fn(overrides.verify ??
    (async () => ({}))) };
  const verdict = await readHistoricalResponsesCheckpoint({
    link: overrides.link ?? link, binding: overrides.binding ?? binding,
    checkpointEventId: "event:measured", checkpointId: "checkpoint:compiled-walk",
    signal: overrides.signal,
    nowMs: overrides.nowMs ?? Date.parse("2026-10-09T12:00:00.000Z"),
  }, verifier as never, readers);
  return { verdict, readers, verifier };
};

describe("read-only historical Responses checkpoint", () => {
  it("uses only exact protected event IDs without the live five-second filter", async () => {
    const query = vi.fn(async (sql: string, values: unknown[]) => ({ rows: [
      sql.includes("helix_environment_temporal_plan_admissions") ? lineage() :
      sql.includes("helix_environment_action_workflow_events") ? {
        event_id: "event:action", event_payload: actionEvent(),
        event_hash: environmentConnectorSha256(actionEvent()),
        producer_epoch_ref: plan.identity.producer_epoch } : {
        event_id: "event:measured", event_payload: environmentEvent(),
        event_hash: environmentConnectorSha256(environmentEvent()) },
    ] }));
    vi.spyOn(database, "readSharedRealtimeRoomDatabase")
      .mockResolvedValue({ query } as never);
    const result = await readHistoricalResponsesCheckpoint({ link, binding,
      checkpointEventId: "event:measured", checkpointId: "checkpoint:compiled-walk",
      nowMs: Date.parse("2026-10-09T12:00:00.000Z") },
    { verifyTaskAssociation: vi.fn(async () => ({})) } as never);
    expect(result.status).toBe("historical_checkpoint_verified");
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[0][1]).toEqual(["request:child"]);
    expect(query.mock.calls[1][1]).toEqual(["event:measured",
      plan.identity.environment_id, plan.identity.producer_epoch, "workflow:one"]);
    expect(query.mock.calls[2][1]).toEqual(["request:root", "workflow:one",
      "event:action"]);
    expect(query.mock.calls.every(([sql]) => !sql.includes("now()-interval")))
      .toBe(true);
  });

  it("reverifies a month-old measured pair after the live admission window", async () => {
    expect(residentPlan.plan_id).not.toBe(plan.plan_id);
    const first = await run(); const second = await run();
    expect(second.verdict).toEqual(first.verdict);
    expect(first.verdict).toMatchObject({ status: "historical_checkpoint_verified",
      action_request_id: "request:child", resident_action_request_id: "request:root",
      checkpoint_event_id: "event:measured", action_event_id: "event:action",
      historical_evidence_only: true, current_admission_authority: false,
      execution_authority: false, automatic_replay_allowed: false });
    expect(first.verifier.verifyTaskAssociation).toHaveBeenCalledTimes(2);
    expect(first.readers.readEnvironmentEvent).toHaveBeenCalledWith("event:measured",
      plan.identity.environment_id, plan.identity.producer_epoch, "workflow:one");
    expect(first.readers.readActionEvent).toHaveBeenCalledWith("request:root",
      "workflow:one", "event:action");
  });

  it("rejects missing, tampered and wrong-epoch evidence", async () => {
    expect((await run({ row: null })).verdict).toMatchObject({ status: "blocked",
      reason: "history_missing" });
    expect((await run({ event: null })).verdict).toMatchObject({ status: "blocked",
      reason: "history_missing" });
    expect((await run({ action: null })).verdict).toMatchObject({ status: "blocked",
      reason: "history_missing" });
    for (const change of [{ eventHash: hash("f") }, { actionHash: hash("f") },
      { actionEpoch: "epoch:wrong" }]) {
      expect((await run(change)).verdict).toMatchObject({ status: "blocked",
        reason: "history_invalid", current_admission_authority: false });
    }
  });

  it("does not promote a non-progress workflow event to measured checkpoint proof", async () => {
    const wrongEnvironmentType = environmentEvent();
    wrongEnvironmentType.event_type = "workflow.started";
    expect((await run({ event: wrongEnvironmentType })).verdict).toMatchObject({
      status: "blocked", reason: "history_invalid",
      current_admission_authority: false, automatic_replay_allowed: false });
    const wrongActionType = actionEvent();
    wrongActionType.event_type = "workflow.started";
    expect((await run({ action: wrongActionType })).verdict).toMatchObject({
      status: "blocked", reason: "history_invalid",
      current_admission_authority: false, automatic_replay_allowed: false });
  });

  it("rejects altered checkpoint, producer identity, manual state and chronology", async () => {
    const changed = environmentEvent();
    changed.attributes.workflow_measurements = { ...measurements,
      checkpoint_settlements: [{ ...settlement, tick_index: 11 }] };
    expect((await run({ event: changed })).verdict).toMatchObject({ status: "blocked",
      reason: "history_invalid" });
    const wrongSource = environmentEvent(); wrongSource.source_id = "source:wrong";
    expect((await run({ event: wrongSource })).verdict).toMatchObject({ status: "blocked",
      reason: "history_invalid" });
    const manual = environmentEvent();
    manual.attributes.active_workflow.manual_override_detected = true;
    expect((await run({ event: manual })).verdict).toMatchObject({ status: "blocked",
      reason: "history_invalid" });
    expect((await run({ nowMs: Date.parse("2026-09-05T23:59:59.000Z") })).verdict)
      .toMatchObject({ status: "blocked", reason: "history_invalid" });
    expect((await run({ row: { ...lineage(), admitted_at:
      "2026-09-06T00:00:01.000Z" } })).verdict)
      .toMatchObject({ status: "blocked", reason: "history_invalid" });
  });

  it("rejects stale binding, cancellation and mid-read revocation", async () => {
    const wrong = { ...binding, bindingEpoch: 3 };
    const mismatched = await run({ binding: wrong });
    expect(mismatched.verdict).toMatchObject({ status: "blocked",
      reason: "binding_mismatch" });
    expect(mismatched.readers.readLineage).not.toHaveBeenCalled();
    const abort = new AbortController(); abort.abort();
    const canceled = await run({ signal: abort.signal });
    expect(canceled.verdict).toMatchObject({ status: "blocked",
      reason: "read_cancelled" });
    expect(canceled.readers.readLineage).not.toHaveBeenCalled();
    let checks = 0;
    expect((await run({ verify: async () => {
      if (++checks === 2) throw new Error("revoked"); return {};
    } })).verdict).toMatchObject({ status: "blocked", reason: "binding_mismatch" });
  });
});

describe("joined post-terminal Responses outcome", () => {
  it("rejects a changed retained root-result payload under its stored hash", async () => {
    const row = { ...rootStoredRow(), result_payload: {
      ...rootResultPayload, summary: "A different result was substituted." } };
    vi.spyOn(database, "readSharedRealtimeRoomDatabase").mockResolvedValue({
      query: vi.fn(async () => ({ rows: [row] })),
    } as never);
    await expect(readEnvironmentActionObservation("request:root"))
      .rejects.toThrow("environment_action_result_hash_mismatch");
  });

  it("joins a retained native checkpoint to a settled result", async () => {
    const query = vi.fn(async (sql: string) => ({ rows: [
      sql.includes("JOIN helix_environment_action_results") ? rootStoredRow() :
      sql.includes("ORDER BY sequence DESC") ? {
        event_id: "event:action", event_payload: actionEvent(),
        event_hash: environmentConnectorSha256(actionEvent()),
        producer_epoch_ref: plan.identity.producer_epoch } :
      sql.includes("responses_decision_snapshot") ? decisionRow() :
      sql.includes("resident.run_id") ? childLineageRow() :
      sql.includes("helix_environment_temporal_plan_admissions") ? lineage() :
      sql.includes("helix_environment_action_workflow_events") ? {
        event_id: "event:action", event_payload: actionEvent(),
        event_hash: environmentConnectorSha256(actionEvent()),
        producer_epoch_ref: plan.identity.producer_epoch } : {
        event_id: "event:measured", event_payload: environmentEvent(),
        event_hash: environmentConnectorSha256(environmentEvent()) },
    ] }));
    vi.spyOn(database, "readSharedRealtimeRoomDatabase")
      .mockResolvedValue({ query } as never);
    const store = { verifyTaskAssociation: vi.fn(async () => ({})) };
    const readDecisionSource = vi.fn((
      input: Parameters<typeof readProtectedResponsesDecisionSource>[0],
      verifier: Parameters<typeof readProtectedResponsesDecisionSource>[1]) =>
      readProtectedResponsesDecisionSource(input, verifier));
    const readResult = vi.fn((
      input: Parameters<typeof reconcileStoredResponsesActionResult>[0],
      verifier: Parameters<typeof reconcileStoredResponsesActionResult>[1]) =>
      reconcileStoredResponsesActionResult(input, verifier, {
        readCanonicalObservation: async () => null,
        readResidentResult: reconcileResidentResponsesActionResult,
      }));
    const verdict = await readStoredResponsesCausalOutcomeReentry({
      link: causalLink, binding, checkpointEventId: "event:measured",
      checkpointId: "checkpoint:compiled-walk",
      nowMs: Date.parse("2026-10-09T12:00:00.000Z"),
    }, store as never, {
      readCheckpoint: readHistoricalResponsesCheckpoint,
      readOutcome: (input, verifier) => readStoredResponsesOutcomeReentry(
        input, verifier, { readDecisionSource: readDecisionSource as never,
          readResult: readResult as never }),
    });
    expect(verdict).toMatchObject({ status: "outcome_recorded",
      decision_id: "decision:one", choice_id: "advance:one",
      action_request_id: "request:child",
      resident_action_request_id: "request:root", outcome: "failed",
      result_evidence_ref:
        `environment_action_evidence:${environmentConnectorSha256(rootResultPayload)
          .slice("sha256:".length, 48)}`,
      progress_observation_refs: ["event:action"],
      checkpoint: { event_id: "event:measured",
        action_event_id: "event:action", checkpoint_id: "checkpoint:compiled-walk",
        world_tick_index: 200 },
      historical_evidence_only: true, current_admission_authority: false,
      execution_authority: false, goal_progress_verified: false,
      automatic_retry_allowed: false });
    expect(query).toHaveBeenCalledTimes(7);
    expect(query.mock.calls.some(([sql]) => sql.includes("responses_decision_snapshot")))
      .toBe(true);
    expect(query.mock.calls.some(([sql]) => sql.includes("resident.run_id")))
      .toBe(true);
    expect(readResult).toHaveBeenCalledTimes(1);
  });

  it("rejects a false resident root, unrelated action event or reversed chronology", async () => {
    const historical = (await run({ link: causalLink })).verdict;
    if (historical.status !== "historical_checkpoint_verified")
      throw new Error("native checkpoint fixture is invalid");
    const store = { verifyTaskAssociation: vi.fn(async () => ({})) };
    const base = await readStoredResponsesOutcomeReentry({ link: causalLink,
      binding }, store as never, {
      readDecisionSource: vi.fn(async () => ({
        status: "decision_source_verified", source: decisionSource })) as never,
      readResult: vi.fn(async () => terminalResult()) as never });
    if (base.status !== "outcome_recorded")
      throw new Error("terminal outcome fixture is invalid");
    const input = { link: causalLink, binding,
      checkpointEventId: "event:measured",
      checkpointId: "checkpoint:compiled-walk" };
    for (const outcome of [
      { ...base, resident_action_request_id: "request:other" },
      { ...base, progress_observation_refs: ["event:unrelated"] },
      { ...base, observed_at: "2026-09-05T23:59:59.000Z" },
    ]) {
      const verdict = await readStoredResponsesCausalOutcomeReentry(input,
        store as never, {
          readCheckpoint: vi.fn(async () => historical) as never,
          readOutcome: vi.fn(async () => outcome) as never });
      expect(verdict).toMatchObject({ status: "blocked",
        reason: "checkpoint_result_mismatch", automatic_retry_allowed: false });
    }
  });

  it("withholds the result when native history is tampered or the read is canceled", async () => {
    const tampered = (await run({ link: causalLink,
      eventHash: hash("f") })).verdict;
    const readOutcome = vi.fn(async () => {
      throw new Error("result must not be read");
    });
    const store = { verifyTaskAssociation: vi.fn(async () => ({})) };
    const input = { link: causalLink, binding,
      checkpointEventId: "event:measured",
      checkpointId: "checkpoint:compiled-walk" };
    const verdict = await readStoredResponsesCausalOutcomeReentry(input,
      store as never, { readCheckpoint: vi.fn(async () => tampered) as never,
        readOutcome: readOutcome as never });
    expect(verdict).toMatchObject({ status: "blocked",
      reason: "checkpoint_unavailable", automatic_retry_allowed: false });
    expect(readOutcome).not.toHaveBeenCalled();
    const abort = new AbortController(); abort.abort();
    const canceled = await readStoredResponsesCausalOutcomeReentry({ ...input,
      signal: abort.signal }, store as never, {
      readCheckpoint: vi.fn() as never, readOutcome: readOutcome as never });
    expect(canceled).toMatchObject({ status: "blocked", reason: "read_cancelled" });
    expect(readOutcome).not.toHaveBeenCalled();
  });
});

describe("joined in-motion Responses feedback", () => {
  const { plan_hash: _childHash, ...detourDraft } = plan;
  const detourPlan = buildHelixEnvironmentTemporalPlan({ ...detourDraft,
    plan_id: "plan:detour", previous_plan_id: plan.plan_id,
    previous_plan_hash: plan.plan_hash,
    identity: { ...plan.identity,
      observation_revision: plan.identity.observation_revision + 1,
      affordance_revision: plan.identity.affordance_revision + 1 },
    clocks: { ...plan.clocks,
      environment: { ...plan.clocks.environment, sequence: 3 } },
    nodes: plan.nodes.map(node => node.kind === "action" ? { ...node,
      arguments: { ...node.arguments, direction: "right" } } : node),
  });
  const obstacleSource = () => verifiedHelixEnvironmentActionChoiceSourceSchema.parse({
    ...decisionSource,
    context: { ...decisionSource.context,
      predecessor_plan_id: plan.plan_id,
      predecessor_plan_hash: plan.plan_hash,
      checkpoint_id: "checkpoint:compiled-walk",
      checkpoint_event_id: "event:measured",
      checkpoint_event_hash: environmentConnectorSha256(environmentEvent()),
      observation_ref: "observation:obstacle",
      observation_revision: decisionSource.context.observation_revision + 1,
      affordance_revision: decisionSource.context.affordance_revision + 1,
      current_unit: 3, current_monotonic_ms: 1_700 },
    observation_summary: "measured headroom obstacle; forward is blocked",
    candidates: [{ candidate_id: "detour:one", plan_id: detourPlan.plan_id,
      plan_hash: detourPlan.plan_hash, action_code: "walk_to_waypoint",
      target_ref: "waypoint:detour", estimated_units: 8 }],
  });

  it("opens a changed menu only while retained child and root are running", async () => {
    let rootStatus: "running" | "failed" = "running";
    let childStatus: "running" | "paused_manual_override" = "running";
    const query = vi.fn(async (sql: string) => {
      const row = sql.includes("responses_decision_snapshot") ? decisionRow() :
        sql.includes("resident.run_id") ? { ...childLineageRow(),
          recorded_status: childStatus, resident_recorded_status: rootStatus } :
        sql.includes("JOIN helix_environment_action_results")
          ? rootStatus === "failed" ? rootStoredRow() : null :
        sql.includes("helix_environment_temporal_plan_admissions") ? lineage() :
        sql.includes("helix_environment_action_workflow_events") ? {
          event_id: "event:action", event_payload: actionEvent(),
          event_hash: environmentConnectorSha256(actionEvent()),
          producer_epoch_ref: plan.identity.producer_epoch } : {
          event_id: "event:measured", event_payload: environmentEvent(),
          event_hash: environmentConnectorSha256(environmentEvent()) };
      return { rows: row ? [row] : [] };
    });
    vi.spyOn(database, "readSharedRealtimeRoomDatabase")
      .mockResolvedValue({ query } as never);
    const store = { verifyTaskAssociation: vi.fn(async () => ({})) };
    const input = { link: causalLink, binding,
      checkpointEventId: "event:measured",
      checkpointId: "checkpoint:compiled-walk",
      nowMs: Date.parse("2026-10-09T12:00:00.000Z"),
      loadVerifiedCurrentSource: async () => obstacleSource() };
    const ready = await readStoredResponsesProgressFeedback(input,
      store as never);
    expect(ready).toMatchObject({ status: "progress_ready",
      action_request_id: "request:child", decision_id: "decision:one",
      observation_ref: "observation:obstacle",
      source: { candidates: [{ candidate_id: "detour:one" }] },
      native_result_verified: false, execution_authority: false,
      automatic_retry_allowed: false });
    expect(query.mock.calls.some(([sql]) => sql.includes("responses_decision_snapshot")))
      .toBe(true);
    expect(query.mock.calls.filter(([sql]) => sql.includes("JOIN helix_environment_action_results")))
      .toHaveLength(2);

    const loadVerifiedSource = async () => {
      const current = await readStoredResponsesProgressFeedback(input,
        store as never);
      return current.status === "progress_ready" ? current.source : null;
    };
    const providerTransport = vi.fn(async (menu: { observation_summary: string;
      candidates: { candidate_id: string }[] }) => {
      expect(menu.observation_summary).toContain("headroom obstacle");
      expect(menu.candidates.map(candidate => candidate.candidate_id))
        .toEqual(["detour:one"]);
      return new Response(JSON.stringify({ id: "response:detour",
        object: "response", status: "completed", error: null,
        incomplete_details: null,
        output: [{ type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: JSON.stringify({
            choice_id: "detour:one", rationale_code: "headroom_blocked" }) }] }] }),
      { status: 200 });
    });
    const next = await invokeResponsesActionActor({ model: "fixture:model",
      hostDecisionId: "decision:two", requestedHorizonUnits: 8,
      requestedLifetimeMs: 300, loadVerifiedSource,
      providerTransport: providerTransport as never });
    expect(next).toMatchObject({ status: "proposed",
      proposal: { decision_id: "decision:two", choice_id: "detour:one",
        plan_id: "plan:detour", target_ref: "waypoint:detour",
        execution_authority: false }, execution_authority: false });
    expect(providerTransport).toHaveBeenCalledTimes(1);
    if (next.status !== "proposed") throw new Error("detour fixture did not propose");
    const broker = vi.fn(async () => ({ action_request_id: "request:detour" }));
    const admissionInput = {
      receipt: next, loadVerifiedSource,
      trustedCandidates: [{ candidate_id: "detour:one",
        action_code: "walk_to_waypoint", target_ref: "waypoint:detour",
        estimated_units: 8, plan: detourPlan,
        compilation: { target: "serial", options: {
          mutation_scope: { world_mutation_allowed: false,
            max_block_mutations: 0, max_inventory_transfers: 0,
            allowed_block_ids: [], allowed_regions: [], combat_allowed: false },
        } } }],
      temporal: { context: { profileId: "profile:one",
        participantId: "participant:one", runId: "run:one",
        goalId: plan.identity.goal_id, expectedRevision: plan.identity.goal_revision,
        roomId: "room:one", turnId: "turn:detour",
        priorTurnId: "turn:prior", probeRequestId: "probe:detour" },
        association: { kind: "reasoning_binding", associationId: binding.bindingId,
          associationEpoch: binding.bindingEpoch, profileRef: binding.profileRef,
          runId: binding.runId, roomId: "room:one",
          participantId: "participant:one",
          continuationRef: binding.clientContinuationRef },
        frontierId: "frontier:detour" },
      binding,
      request: { run_id: binding.runId, room_id: "room:one",
        participant_id: "participant:one",
        action_authority_id: plan.identity.authority_id,
        provider_execution_id: next.proposal.decision_id,
        idempotency_key: responsesActionDecisionIdempotencyKey({
          decisionId: next.proposal.decision_id,
          bindingId: binding.bindingId, bindingEpoch: binding.bindingEpoch }),
        environment_binding_id: plan.identity.environment_id,
        source_id: plan.identity.source_id,
        subject_binding_id: plan.identity.subject_id,
        action_kind: "execute_sequence" },
    };
    const admissionDependencies = {
      readVerifiedNavEqAcceptance: async () => ({ status: "live_accepted",
        profile_ref: binding.profileRef, adapter_id: detourPlan.adapter_id,
        adapter_version: detourPlan.adapter_version,
        resident_executor_version: detourPlan.resident_executor_version,
        artifact_hash: hash("d"), evidence_ref: "nav-eq:fixture" }),
      temporalPreflight: (async (input: { plan: typeof detourPlan }) => ({
        plan: input.plan,
        preflight_only: true, execution_authority: false })) as never,
      admit: broker as never,
    };
    const admitted = await admitResponsesActionChoice(admissionInput as never,
      store as never, async () => {}, admissionDependencies);
    expect(admitted).toMatchObject({ status: "admitted",
      decision_action_link: { decision_id: "decision:two",
        choice_id: "detour:one", plan_id: detourPlan.plan_id,
        plan_hash: detourPlan.plan_hash,
        action_request_id: "request:detour" },
      selection_is_execution_proof: false });
    expect(broker).toHaveBeenCalledTimes(1);
    expect(broker.mock.calls[0][0]).toMatchObject({
      responsesDecisionSnapshot: { proposal: { decision_id: "decision:two",
        choice_id: "detour:one" },
        source: { context: { checkpoint_event_id: "event:measured" } } },
    });

    rootStatus = "failed";
    const staleBroker = vi.fn();
    const denied = await admitResponsesActionChoice(admissionInput as never,
      store as never, async () => {}, {
        ...admissionDependencies, admit: staleBroker as never });
    expect(denied).toMatchObject({ status: "blocked",
      reason: "source_unavailable", selection_is_execution_proof: false });
    expect(staleBroker).not.toHaveBeenCalled();
    rootStatus = "running";

    const late = await invokeResponsesActionActor({ model: "fixture:model",
      hostDecisionId: "decision:late", requestedHorizonUnits: 8,
      requestedLifetimeMs: 300, loadVerifiedSource,
      providerTransport: (async menu => {
        rootStatus = "failed";
        return providerTransport(menu);
      }) as never });
    expect(late).toMatchObject({ status: "unavailable",
      reason: "source_unavailable", execution_authority: false });
    rootStatus = "running";

    const settledMidRead = await readStoredResponsesProgressFeedback({
      ...input, loadVerifiedCurrentSource: async () => {
        rootStatus = "failed";
        return obstacleSource();
      } },
    store as never);
    expect(settledMidRead).toMatchObject({ status: "blocked",
      reason: "native_result_not_pending", automatic_retry_allowed: false });

    rootStatus = "running";
    childStatus = "paused_manual_override";
    const takeover = await readStoredResponsesProgressFeedback(input,
      store as never);
    expect(takeover).toMatchObject({ status: "blocked",
      reason: "native_result_not_pending", automatic_retry_allowed: false });
  });
});
