import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  buildHelixEnvironmentTemporalPlan,
  serializeHelixEnvironmentPlanHashContent,
  canonicalEnvironmentTimeValue,
} from "@shared/helix-environment-time";
import { compileEnvironmentTimePlanToMinecraftFluidSequenceArtifact } from "../minecraft-environment-time-compiler";
import { HELIX_MINECRAFT_PLAYER_NAVIGATE_CAPABILITY } from "@shared/helix-minecraft-player-capabilities";
import { verifyNativeNavigationReaction } from "../responses-native-navigation-reaction";

it("compiles a short locally stabilized navigation maneuver for the native handoff", () => {
  const template = JSON.parse(readFileSync(
    "minecraft/helix-fabric-player-agent/src/test/resources/compiled-rolling-walk.json", "utf8"));
  const { plan_hash: ignored, ...draft } = template.source;
  const source = buildHelixEnvironmentTemporalPlan({ ...draft,
    plan_id: "plan:bounded-navigation", maximum_total_units: 20,
    watermarks: { ...draft.watermarks, decision_unit: 0,
      stop_unit: 16, committed_through_unit: 17 },
    lanes: [{ lane_id: "locomotion", priority: 100,
      resource_keys: ["resource:camera", "resource:locomotion"] }],
    nodes: draft.nodes.map((node: any) => node.kind === "action" ? { ...node,
      capability_id: HELIX_MINECRAFT_PLAYER_NAVIGATE_CAPABILITY,
      required_resources: ["resource:camera", "resource:locomotion"],
      arguments: { action_kind: "navigate_to",
        destination: { x: 0, y: 64, z: 1 }, arrival_radius: 0.25,
        allow_sprint: false, allow_dig: false, allow_place: false,
        max_duration_ms: 650, max_distance_blocks: 2,
        engine_preference: "native_fabric" },
      timing: { earliest_start_unit: 0, latest_start_unit: 0,
        maximum_duration_units: 16 },
    } : node),
  });
  const artifact = compileEnvironmentTimePlanToMinecraftFluidSequenceArtifact({
    plan: source, mutation_scope: template.artifact.arguments.mutation_scope,
    resource_bindings: { "resource:camera": "camera",
      "resource:locomotion": "locomotion" },
  });
  expect(source.maximum_total_units).toBe(20);
  expect(artifact.arguments.nodes.find(node => node.node_kind === "workflow_action"))
    .toMatchObject({ action: { action_kind: "navigate_to",
      engine_preference: "native_fabric", allow_dig: false,
      allow_place: false }, latest_start_tick: 0 });
  expect(artifact.arguments.mutation_scope).toMatchObject({
    world_mutation_allowed: false, max_block_mutations: 0,
    max_inventory_transfers: 0,
  });
  mkdirSync("minecraft/helix-fabric-player-agent/build", { recursive: true });
  writeFileSync("minecraft/helix-fabric-player-agent/build/server-compiled-navigation-slice.json",
    JSON.stringify({ source, artifact,
      plan_canonical_json: serializeHelixEnvironmentPlanHashContent(source) }));
});

it.runIf(process.env.HELIX_NATIVE_COMPILED_REACTION === "1")(
  "projects the measured Java navigation reflex only when all three event lanes agree", () => {
    const measured = JSON.parse(readFileSync(
      "minecraft/helix-fabric-player-agent/build/native-navigation-reaction-slice.json", "utf8"));
    const project = (reaction: unknown) => verifyNativeNavigationReaction({
      environmentMeasurements: { resident_child_navigation_reaction: reaction },
      pairedActionMeasurements: { resident_child_navigation_reaction: reaction },
      latestActionMeasurements: { resident_child_navigation_reaction: reaction },
    });
    expect(project(measured.advance)).toMatchObject({ status: "verified", reaction: {
      local_reaction_code: "navigation_advance", horizontal_collision: false,
    } });
    expect(project(measured.collision)).toMatchObject({ status: "verified", reaction: {
      local_reaction_code: "navigation_collision_jump", horizontal_collision: true,
    } });
    expect(project(measured.hazard)).toMatchObject({ status: "verified", reaction: {
      local_reaction_code: "navigation_safety_stop",
    } });
    expect(project(measured.hazard)).not.toHaveProperty("reaction.reason_code");
    expect(measured).toMatchObject({ controls_released: true, terminal_status: "FAILED" });
    expect(verifyNativeNavigationReaction({
      environmentMeasurements: { resident_child_navigation_reaction: measured.collision },
      pairedActionMeasurements: { resident_child_navigation_reaction: measured.collision },
      latestActionMeasurements: { resident_child_navigation_reaction: measured.hazard },
    })).toEqual({ status: "unsettled" });
  });

it("compiles a four-plan continuous chain with movement covering each committed handoff", () => {
  const template = JSON.parse(readFileSync(
    "minecraft/helix-fabric-player-agent/src/test/resources/compiled-rolling-walk.json", "utf8"));
  const { plan_hash: ignored, ...draft } = template.source;
  const chain: Array<Record<string, any>> = [];
  for (let index = 0; index < 4; index++) {
    const start = index * 21;
    const previous = chain.at(-1)?.source;
    const source = buildHelixEnvironmentTemporalPlan({ ...draft,
      plan_id: `plan:continuous:${index}`, previous_plan_id: previous?.plan_id ?? null,
      previous_plan_hash: previous?.plan_hash ?? null,
      identity: { ...draft.identity, environment_id: "env", source_id: "source", subject_id: "subject",
        authority_id: "authority", authority_revision: 1, goal_id: "goal", goal_revision: 1,
        observation_revision: draft.identity.observation_revision + index,
        affordance_revision: draft.identity.affordance_revision + index },
      // The terminal plan has no reserved successor to extend its stop window.
      // Permit its zero-effect completion tick before the outer safety stop.
      watermarks: { ...draft.watermarks, decision_unit: start,
        stop_unit: start + (index === 3 ? 22 : 20), committed_through_unit: start + (index === 3 ? 23 : 21) },
      nodes: draft.nodes.map((node: any) => node.kind === "action" ? { ...node,
        arguments: { ...node.arguments, duration_ms: 1050 },
        // The next tick verifies completed motion without another movement
        // effect; it must fit the typed workflow timeout at the handoff.
        timing: { earliest_start_unit: start, latest_start_unit: start, maximum_duration_units: 22 },
      } : node),
    });
    const artifact = compileEnvironmentTimePlanToMinecraftFluidSequenceArtifact({ plan: source,
      mutation_scope: template.artifact.arguments.mutation_scope,
      resource_bindings: { "resource:locomotion": "locomotion" } });
    const { compilation_hash, ...content } = artifact;
    expect(artifact.arguments.nodes.find(node => node.node_kind === "workflow_action"))
      .toMatchObject({ earliest_tick: start, latest_start_tick: start, action: { duration_ms: 1050 } });
    chain.push({ source, artifact, plan_canonical_json: serializeHelixEnvironmentPlanHashContent(source),
      compilation_canonical_json: JSON.stringify(canonicalEnvironmentTimeValue(content)) });
  }
  for (let index = 1; index < chain.length; index++) {
    expect(chain[index].source.previous_plan_hash).toBe(chain[index - 1].source.plan_hash);
    expect(chain[index].source.watermarks.decision_unit).toBe(chain[index - 1].source.watermarks.committed_through_unit);
  }
  mkdirSync("minecraft/helix-fabric-player-agent/build", { recursive: true });
  writeFileSync("minecraft/helix-fabric-player-agent/build/server-compiled-continuous-chain.json", JSON.stringify(chain));

  // A separate collision replay keeps the known-good continuous fixture
  // unchanged while offering a materially different final maneuver to the
  // model: native camera alignment, then a short eastward waypoint approach.
  const detourChain = [...chain];
  const { plan_hash: _lastHash, ...lastDraft } = chain[3].source;
  const detour = buildHelixEnvironmentTemporalPlan({ ...lastDraft,
    plan_id: "plan:continuous:collision-detour",
    lanes: [{ lane_id: "locomotion", priority: 100,
      resource_keys: ["resource:camera", "resource:locomotion"] }],
    nodes: lastDraft.nodes.map((node: any) => node.kind === "action" ? { ...node,
      capability_id: HELIX_MINECRAFT_PLAYER_NAVIGATE_CAPABILITY,
      required_resources: ["resource:camera", "resource:locomotion"],
      arguments: { action_kind: "navigate_to",
        destination: { x: 8.5, y: 64, z: 0 }, arrival_radius: 0.25,
        allow_sprint: false, allow_dig: false, allow_place: false,
        max_duration_ms: 1100, max_distance_blocks: 3,
        engine_preference: "native_fabric" },
    } : node),
  });
  const detourArtifact = compileEnvironmentTimePlanToMinecraftFluidSequenceArtifact({
    plan: detour, mutation_scope: template.artifact.arguments.mutation_scope,
    resource_bindings: { "resource:camera": "camera",
      "resource:locomotion": "locomotion" },
  });
  const { compilation_hash: _detourHash, ...detourContent } = detourArtifact;
  detourChain[3] = { source: detour, artifact: detourArtifact,
    plan_canonical_json: serializeHelixEnvironmentPlanHashContent(detour),
    compilation_canonical_json: JSON.stringify(canonicalEnvironmentTimeValue(detourContent)) };
  expect(detour.previous_plan_hash).toBe(chain[2].source.plan_hash);
  expect(detourArtifact.arguments.nodes.find(node => node.node_kind === "workflow_action"))
    .toMatchObject({ action: { action_kind: "navigate_to",
      destination: { x: 8.5, y: 64, z: 0 }, allow_dig: false,
      allow_place: false } });
  writeFileSync("minecraft/helix-fabric-player-agent/build/server-compiled-collision-detour-chain.json",
    JSON.stringify(detourChain));
});

it("generates four linked scheduled walks with a separate pre-motion launch window", () => {
  const template = JSON.parse(readFileSync(
    "minecraft/helix-fabric-player-agent/src/test/resources/compiled-rolling-walk.json", "utf8"));
  const { plan_hash: ignored, ...draft } = template.source;
  const plans: Array<{ source: ReturnType<typeof buildHelixEnvironmentTemporalPlan>; artifact: ReturnType<typeof compileEnvironmentTimePlanToMinecraftFluidSequenceArtifact> }> = [];
  for (let index = 0; index < 4; index++) {
    const start = 8 + index * 10;
    const previous = plans.at(-1)?.source;
    const source = buildHelixEnvironmentTemporalPlan({
      ...draft,
      plan_id: `plan:scheduled:${index}`,
      previous_plan_id: previous?.plan_id ?? null,
      previous_plan_hash: previous?.plan_hash ?? null,
      watermarks: { ...draft.watermarks, decision_unit: start, stop_unit: start + 9, committed_through_unit: start + 10 },
      nodes: draft.nodes.map((node: any) => node.kind === "action" ? {
        ...node,
        arguments: { ...node.arguments, duration_ms: 500 },
        timing: { earliest_start_unit: start, latest_start_unit: start, maximum_duration_units: 20 },
      } : node),
    });
    const artifact = compileEnvironmentTimePlanToMinecraftFluidSequenceArtifact({
      plan: source, mutation_scope: template.artifact.arguments.mutation_scope,
      resource_bindings: { "resource:locomotion": "locomotion" },
    });
    expect(artifact.arguments.nodes.find(node => node.node_kind === "workflow_action"))
      .toMatchObject({ earliest_tick: start, latest_start_tick: start, action: { duration_ms: 500 } });
    expect(artifact.execution_authority).toBe(false);
    plans.push({ source, artifact });
  }
  expect(plans).toEqual(JSON.parse(readFileSync(
    "minecraft/helix-fabric-player-agent/src/test/resources/compiled-scheduled-handoff.json", "utf8")));
});

it.each(["narrow", "wide"])("generates a hash-linked server-compiled pair (%s)", mode => {
  const template = JSON.parse(
    readFileSync(
      "minecraft/helix-fabric-player-agent/src/test/resources/compiled-rolling-walk.json",
      "utf8",
    ),
  );
  const { plan_hash: ignored, ...draft } = template.source;
  expect(ignored).toMatch(/^sha256:/);
  const root = buildHelixEnvironmentTemporalPlan({
    ...draft,
    plan_id: "plan:0",
    watermarks: mode === "wide" ? { ...draft.watermarks, stop_unit: 20, committed_through_unit: 21 } : draft.watermarks,
    identity: {
      ...draft.identity,
      environment_id: "env",
      source_id: "source",
      subject_id: "subject",
      authority_id: "authority",
      authority_revision: 1,
      goal_id: "goal",
      goal_revision: 1,
    },
  });
  const child = buildHelixEnvironmentTemporalPlan({
    ...draft,
    plan_id: "plan:1",
    previous_plan_id: root.plan_id,
    previous_plan_hash: root.plan_hash,
    identity: { ...root.identity, affordance_revision: root.identity.affordance_revision + 1 },
    // The clock is the observed origin, not a future activation timestamp.
    // Successor watermarks extend the same observed clock beyond the root.
    clocks: root.clocks,
    nodes: draft.nodes.map((node: any) =>
      node.kind === "action"
        ? {
            ...node,
            timing: {
              ...node.timing,
              earliest_start_unit: Math.max(
                node.timing.earliest_start_unit,
                root.watermarks.committed_through_unit,
              ),
            },
          }
        : node,
    ),
    watermarks: { ...root.watermarks, stop_unit: root.watermarks.committed_through_unit + 1,
      committed_through_unit: root.watermarks.committed_through_unit + 2 },
  });
  const compile = (source: typeof root) => {
    const artifact = compileEnvironmentTimePlanToMinecraftFluidSequenceArtifact(
      {
        plan: source,
        mutation_scope: template.artifact.arguments.mutation_scope,
        resource_bindings: { "resource:locomotion": "locomotion" },
      },
    );
    const { compilation_hash, ...content } = artifact;
    return {
      source,
      artifact,
      plan_canonical_json: serializeHelixEnvironmentPlanHashContent(source),
      compilation_canonical_json: JSON.stringify(
        canonicalEnvironmentTimeValue(content),
      ),
    };
  };
  const pair = { root: compile(root), child: compile(child) };
  expect(pair.child.source.previous_plan_hash).toBe(pair.root.source.plan_hash);
  expect(pair.child.source.watermarks.committed_through_unit).toBeGreaterThan(
    root.watermarks.committed_through_unit,
  );
  expect(pair.child.artifact.arguments.sequence_id).toBe("plan:1");
  expect(pair.child.artifact.execution_authority).toBe(false);
  expect(
    child.nodes
      .filter((node) => node.kind === "action")
      .every(
        (node) =>
          node.kind === "action" &&
          child.clocks.environment.sequence + node.timing.earliest_start_unit >=
            root.clocks.environment.sequence +
              root.watermarks.committed_through_unit,
      ),
  ).toBe(true);
  const directory = "minecraft/helix-fabric-player-agent/build";
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    `${directory}/server-compiled-handoff${mode === "wide" ? "-wide" : ""}.json`,
    JSON.stringify(pair),
    "utf8",
  );
});
