import { describe, expect, it, vi } from "vitest";
import * as reflectionSkill from "../../../skills/helix-ask.moral-graph-reflection";
import { buildHelixRecommendedActionAdmissionV1, type HelixRecommendedActionAdmissionEntryV1 } from "@shared/contracts/helix-recommended-action-admission.v1";
import {
  buildMoralGraphReflectionGatewayObservation,
  MORAL_GRAPH_REFLECTION_CAPABILITY,
} from "../workstation-tool-gateway/moral-graph-reflection";

describe("Moral Graph gateway middle-layer observations", () => {
  it("projects civic order and provisioning receipts without making either terminal", async () => {
    const result = await buildMoralGraphReflectionGatewayObservation({
      prompt: [
        "A tenant participates in an inherited order through rent and public provision,",
        "but formal exit is not feasible and participation is not consent.",
        "Trace water and energy resource flows, transport energy, maintenance, and cooperation",
        "without a civilization balance score.",
      ].join(" "),
      refs: ["turn:gateway-middle-layers"],
    });

    expect(result).toMatchObject({
      ok: true,
      admissionStatus: "admitted",
      observationStatus: "succeeded",
      observation: {
        capability_key: MORAL_GRAPH_REFLECTION_CAPABILITY,
        terminal_eligible: false,
        assistant_answer: false,
        post_tool_model_step_required: true,
      },
    });
    expect(result.observation.civic_order_participation).toMatchObject({
      schemaVersion: "civic_order_participation/v1",
      authority: expect.objectContaining({ consent_inference: false, terminal_eligible: false }),
    });
    expect(result.observation.civilization_provisioning_network).toMatchObject({
      schemaVersion: "civilization_provisioning_network/v1",
      authority: expect.objectContaining({
        biological_policy_derivation: false,
        overall_efficiency_score_allowed: false,
        terminal_eligible: false,
      }),
    });
  });

  it("reports blocked action reasons without nulls or confirmation-only reasons", async () => {
    const original = await reflectionSkill.runHelixAskMoralGraphReflectionTool({
      inputKind: "user_prompt", text: "Reflect a synthetic proposed action.", refs: ["test:moral-receipt"],
    });
    const common = {
      panelId: "moral-graph", label: "Synthetic recommendation", mutatesCalculator: false,
      solves: false, objectiveFit: "low", risk: "unknown", requiresConfirmation: true,
      agentExecutable: false, reason: "Synthetic admission fixture.",
    } as const;
    const actions: HelixRecommendedActionAdmissionEntryV1[] = [
      { ...common, actionId: "test:blocked", admission: "blocked", reasonCode: "unknown_action_not_allowlisted", reasonCodes: ["test_blocked", "unknown_action_not_allowlisted"] },
      { ...common, actionId: "test:confirmation", admission: "ask_user", reasonCode: "workspace_mutation_requires_confirmation", reasonCodes: ["test_confirmation"] },
      { ...common, actionId: "test:display", admission: "auto", requiresConfirmation: false, reasonCode: "read_only_allowlisted", reasonCodes: ["test_display"] },
      { ...common, actionId: "test:blocked-without-optional-codes", admission: "blocked", reasonCode: "diagnostic_only_not_executable" },
    ];
    const admission = buildHelixRecommendedActionAdmissionV1({
      prompt: "Synthetic admission fixture.", sourceReceiptId: null, actions,
      admissionId: "test:moral-admission", generatedAt: "2026-01-01T00:00:00.000Z",
    });
    const spy = vi.spyOn(reflectionSkill, "runHelixAskMoralGraphReflectionTool")
      .mockResolvedValue({ ...original, admissions: [admission] });
    try {
      const result = await buildMoralGraphReflectionGatewayObservation({ prompt: "Reflect a synthetic proposed action." });
      expect(result.observation.admission_blocking_reason_codes).toEqual([
        "unknown_action_not_allowlisted", "test_blocked", "diagnostic_only_not_executable",
      ]);
      expect(result.observation.admission_reason_codes).toEqual([]);
      expect(result.observation).toMatchObject({ terminal_eligible: false, assistant_answer: false, post_tool_model_step_required: true });
      expect(admission.actions).toEqual(actions);
    } finally {
      spy.mockRestore();
    }
  });
});
