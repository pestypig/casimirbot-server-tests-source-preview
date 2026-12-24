import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { buildHelixAccountCapabilityPolicy, HELIX_PUBLIC_UI_WORKSTATION_CAPABILITY_IDS, isHelixUserWorkstationControlVisible } from "@shared/helix-account-session";
import {
  HELIX_AGENT_RUN_READ_SCOPE,
  HELIX_AGENT_RUN_WRITE_SCOPE,
} from "@shared/contracts/helix-agent-api.v1";
import { HELIX_SHARED_LIVE_ROOM_READ_SCOPE } from
  "@shared/contracts/helix-shared-live-room-agent.v1";
import { HELIX_ENVIRONMENT_DEVICE_CHECK_LIST_SCHEMA } from
  "@shared/helix-environment-device-check";
import {
  HELIX_MCP_EVIDENCE_OBSERVATION_SCHEMA,
  helixMcpEvidenceObservationSchema,
} from "@shared/contracts/helix-mcp-evidence-capability.v1";
import type { HelixAgentApiPrincipal } from "../../services/helix-agent-api/types";
import type { HelixMcpEvidenceObservation } from
  "@shared/contracts/helix-mcp-evidence-capability.v1";
import { HelixMcpEvidenceObservationStoreError } from
  "../../services/mcp-evidence/observation-store";
import { createHelixMcpServer } from "../helix-mcp-server";
import { HELIX_PUBLIC_UI_CONTROL_CATALOG } from '@shared/helix-public-ui-control-catalog.generated';
import { HELIX_PUBLIC_UI_SURFACE_CATALOG } from '@shared/helix-public-ui-affordance';

const PUBLIC_CONTROLS = HELIX_PUBLIC_UI_CONTROL_CATALOG.filter((control) =>
  isHelixUserWorkstationControlVisible(control.control_id));

const principal = (scopes: readonly string[]): HelixAgentApiPrincipal => ({
  tenantId: "tenant-public-ui-catalog",
  issuer: "https://issuer.example",
  subjectId: "subject-public-ui-catalog",
  accountProfileId: "profile-public-ui-catalog",
  accountType: "user",
  scopes: new Set(scopes),
  tokenExpiresAt: "2099-01-01T00:00:00.000Z",
  accountContext: {
    session_id: "external-oauth:public-ui-catalog",
    profile_id: "profile-public-ui-catalog",
    trusted_account_session: true,
    account_session: null,
    account_policy: buildHelixAccountCapabilityPolicy("user"),
  },
});

const connect = async (
  scopes: readonly string[],
  deviceCheckService?: () => Promise<{
    schema: typeof HELIX_ENVIRONMENT_DEVICE_CHECK_LIST_SCHEMA;
    generated_at: string;
    devices: [];
    content_role: "device_health_observations_not_assistant_answer";
    credential_included: false;
    answer_authority: false;
    assistant_answer: false;
    terminal_eligible: false;
    raw_content_included: false;
  }>,
) => {
  const observations = new Map<string, HelixMcpEvidenceObservation>();
  const mcpEvidenceObservationStore = {
    put: async ({ observation }: { observation: HelixMcpEvidenceObservation }) => {
      observations.set(observation.observation_ref, observation);
    },
    get: async ({ observationRef }: { observationRef: string }) => {
      const observation = observations.get(observationRef);
      if (!observation) throw new HelixMcpEvidenceObservationStoreError(
        "observation_not_found", "The MCP evidence observation does not exist.",
      );
      return observation;
    },
  };
  const server = createHelixMcpServer({
    principal: principal(scopes),
    mcpEvidenceObservationStore,
    deviceCheckService,
  });
  const client = new Client(
    { name: "helix-public-ui-catalog-test", version: "1.0.0" },
    { capabilities: {} },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
};

describe("Helix MCP public UI catalog", () => {
  it("wires Device Check evidence storage on the full MCP surface", async () => {
    const generatedAt = "2026-08-30T22:20:00.000Z";
    const connection = await connect(
      [HELIX_AGENT_RUN_READ_SCOPE, HELIX_SHARED_LIVE_ROOM_READ_SCOPE],
      async () => ({
        schema: HELIX_ENVIRONMENT_DEVICE_CHECK_LIST_SCHEMA,
        generated_at: generatedAt,
        devices: [],
        content_role: "device_health_observations_not_assistant_answer",
        credential_included: false,
        answer_authority: false,
        assistant_answer: false,
        terminal_eligible: false,
        raw_content_included: false,
      }),
    );
    try {
      const result = await connection.client.callTool({
        name: "helix_environment_device_check",
        arguments: {},
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        schema: HELIX_ENVIRONMENT_DEVICE_CHECK_LIST_SCHEMA,
        generated_at: generatedAt,
        devices: [],
        mcp_evidence: {
          capability_id: "helix.environment.device_check.inspect",
          payload_schema: HELIX_ENVIRONMENT_DEVICE_CHECK_LIST_SCHEMA,
        },
      });
    } finally {
      await connection.close();
    }
  });

  it("publishes the public-only catalog as a read-only authenticated tool", async () => {
    const connection = await connect([
      HELIX_AGENT_RUN_READ_SCOPE,
      HELIX_SHARED_LIVE_ROOM_READ_SCOPE,
    ]);
    try {
      const listed = await connection.client.listTools();
      const tool = listed.tools.find((candidate) => candidate.name === "helix_public_ui_catalog") as
        | ((typeof listed.tools)[number] & { _meta?: Record<string, unknown> })
        | undefined;
      expect(tool).toBeDefined();
      expect(tool?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(tool?._meta?.securitySchemes).toEqual([
        { type: "oauth2", scopes: [HELIX_AGENT_RUN_READ_SCOPE] },
      ]);

      const result = await connection.client.callTool({
        name: "helix_public_ui_catalog",
        arguments: {},
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const catalog = result.structuredContent as Record<string, unknown>;
      const allControls = [...catalog.controls as Array<{control_id:string}>];
      let offset = catalog.next_control_offset;
      while (offset !== null) {
        expect(offset).toBe(allControls.length);
        const page = await connection.client.callTool({name:"helix_public_ui_catalog",arguments:{control_offset:offset}});
        expect(page.isError).not.toBe(true);
        const body = page.structuredContent as Record<string,unknown>;
        expect(helixMcpEvidenceObservationSchema.parse(body.mcp_evidence).payload.controls).toEqual(body.controls);
        expect((body.controls as unknown[]).length).toBeGreaterThan(0);
        allControls.push(...body.controls as Array<{control_id:string}>);
        offset = body.next_control_offset;
      }
      expect(allControls).toEqual(PUBLIC_CONTROLS);
      expect((catalog.surfaces as Array<{ surface_id: string }>).some((surface) =>
        surface.surface_id === "workstation.panel.star-watcher")).toBe(true);
      expect(HELIX_PUBLIC_UI_CONTROL_CATALOG.length - PUBLIC_CONTROLS.length).toBe(29);
      expect(allControls.some((control) =>
        control.control_id.includes("realtime-texture-pack") ||
        control.control_id.includes("RealtimeTexturePackControls.tsx"))).toBe(false);
      expect(allControls.some((control) =>
        ["prepare-in-ask", "theory-experiment-target", "theory-experiment-badges", "input", "reset-projection", "continue-execution-closure-in-ask"]
          .some((suffix) => control.control_id === `workstation.panel.workflow-demo-lab.workflow-demo-lab-panel.${suffix}`))).toBe(false);
      expect(allControls.some((control) =>
        control.control_id === "workstation.panel.workflow-demo-lab.workflow-demo-lab-panel.pause")).toBe(true);
      expect(allControls.some((control) =>
        control.control_id === "workstation.panel.postulate-board.postulate-board-panel.void-copy-graph-review-packet-proposal-postulate")).toBe(false);
      expect(allControls.some((control) =>
        control.control_id === "workstation.panel.postulate-board.postulate-board-panel.void-load-board")).toBe(true);
      const paths = catalog.workspace_paths as Array<{panel_id:string;uri:string}>;
      expect(paths.length).toBeGreaterThan(0);
      for(const entry of paths)expect(entry.uri).toBe(`workspace://workspace/panels/${encodeURIComponent(entry.panel_id)}`);
      const pathSearch = await connection.client.callTool({name:'helix_public_ui_catalog',arguments:{search:paths[0].uri.toUpperCase()}});
      expect(pathSearch.isError).not.toBe(true);
      expect((pathSearch.structuredContent as any).workspace_paths).toEqual([paths[0]]);
      const absentSearch = await connection.client.callTool({name:'helix_public_ui_catalog',arguments:{search:'no-such-panel-93d802ef'}});
      expect(absentSearch.isError).not.toBe(true);
      expect((absentSearch.structuredContent as any).workspace_paths).toEqual([]);
      expect((absentSearch.structuredContent as any).controls).toEqual([]);
      expect(catalog).toMatchObject({
        schema: "helix.public_ui_agent_catalog.v1",
        account_type: "user",
        content_role: "public_ui_catalog_observation_not_assistant_answer",
        credential_included: false,
        private_state_included: false,
        answer_authority: false,
        assistant_answer: false,
        terminal_eligible: false,
        raw_content_included: false,
        orphan_capability_ids: [],
        control_binding_failures: [],
        totals: {
          public_surface_count: HELIX_PUBLIC_UI_SURFACE_CATALOG.length,
          public_control_count: PUBLIC_CONTROLS.length,
          public_capability_count: HELIX_PUBLIC_UI_WORKSTATION_CAPABILITY_IDS.length,
          public_mcp_binding_count: 10,
          matched_surface_count: HELIX_PUBLIC_UI_SURFACE_CATALOG.length,
          matched_control_count: PUBLIC_CONTROLS.length,
          matched_capability_count: HELIX_PUBLIC_UI_WORKSTATION_CAPABILITY_IDS.length,
          matched_mcp_binding_count: 10,
        },
      });
      expect(JSON.stringify(catalog)).not.toMatch(
        /developer-only|source_path|handler_expression|handler_source|credential_value|pairing_material|hidden_reasoning/,
      );
      const evidence = helixMcpEvidenceObservationSchema.parse(catalog.mcp_evidence);
      const { mcp_evidence: _mcpEvidence, ...legacyCatalogPayload } = catalog;
      expect(evidence.payload).toEqual(legacyCatalogPayload);
      expect(evidence).toMatchObject({
        schema: HELIX_MCP_EVIDENCE_OBSERVATION_SCHEMA,
        capability_id: "helix.public_ui.catalog.inspect",
        handler_id: "helix.public_ui.catalog.handler",
        payload_schema: "helix.public_ui_agent_catalog.v1",
        payload: {
          totals: {
            public_control_count: PUBLIC_CONTROLS.length,
            public_capability_count: HELIX_PUBLIC_UI_WORKSTATION_CAPABILITY_IDS.length,
            public_mcp_binding_count: 10,
          },
        },
        retention: {
          class: "profile_durable",
          retrieval_allowed: true,
        },
        authority: {
          assistant_answer: false,
          answer_authority: false,
          agent_executable: false,
          terminal_eligible: false,
          raw_content_included: false,
          reentry_required: true,
        },
      });

      const replay = await connection.client.callTool({
        name: "helix_public_ui_catalog",
        arguments: {},
      });
      const replayEvidence = helixMcpEvidenceObservationSchema.parse(
        (replay.structuredContent as Record<string, unknown>).mcp_evidence,
      );
      expect(replayEvidence.observation_ref).not.toBe(evidence.observation_ref);
      expect(replayEvidence.request_fingerprint).toBe(evidence.request_fingerprint);
      expect(replayEvidence.provenance.payload_sha256).toBe(
        evidence.provenance.payload_sha256,
      );

      const retrieval = await connection.client.callTool({
        name: "helix_evidence_observation_get",
        arguments: { observation_ref: evidence.observation_ref },
      });
      expect(retrieval.isError, JSON.stringify(retrieval)).not.toBe(true);
      const retrieved = retrieval.structuredContent as Record<string, unknown>;
      expect(retrieved).toMatchObject({
        schema: "helix.mcp_evidence_retrieval.v1",
        requested_observation_ref: evidence.observation_ref,
        observation: evidence,
        assistant_answer: false,
        agent_executable: false,
        terminal_eligible: false,
        reentry_required: true,
      });
      expect(helixMcpEvidenceObservationSchema.parse(retrieved.mcp_evidence))
        .toMatchObject({
          capability_id: "helix.mcp_evidence.observation.retrieve",
          support_refs: [evidence.observation_ref],
          authority: { assistant_answer: false, terminal_eligible: false },
        });
    } finally {
      await connection.close();
    }
  });

  it("filters Ask and room controls without changing authority", async () => {
    const connection = await connect([HELIX_AGENT_RUN_READ_SCOPE]);
    try {
      const askResult = await connection.client.callTool({
        name: "helix_public_ui_catalog",
        arguments: {
          surface_id: "helix.ask",
          interaction_kind: "act",
          authority_state: "client_local",
          include_capabilities: false,
        },
      });
      const askCatalog = askResult.structuredContent as {
        controls: Array<Record<string, unknown>>;
        capabilities: unknown[];
        mcp_bindings: unknown[];
        mcp_evidence: unknown;
      };
      expect(askCatalog.controls.length).toBeGreaterThan(0);
      expect(askCatalog.controls.every((control) =>
        control.surface_id === "helix.ask" &&
        control.interaction_kind === "act" &&
        control.authority_state === "client_local",
      )).toBe(true);
      expect(askCatalog.capabilities).toEqual([]);
      expect(askCatalog.mcp_bindings).toEqual([]);
      expect(
        helixMcpEvidenceObservationSchema.parse(askCatalog.mcp_evidence).payload,
      ).toMatchObject({ controls: askCatalog.controls, capabilities: [] });

      const roomResult = await connection.client.callTool({
        name: "helix_public_ui_catalog",
        arguments: {
          surface_id: "helix.ask.shared_live_room",
          authority_state: "blocked_pending_contract",
        },
      });
      const roomCatalog = roomResult.structuredContent as {
        controls: Array<Record<string, unknown>>;
        mcp_bindings: unknown[];
      };
      expect(roomCatalog.controls).toEqual(HELIX_PUBLIC_UI_CONTROL_CATALOG.filter(control=>
        control.surface_id === 'helix.ask.shared_live_room' && control.authority_state === 'blocked_pending_contract'));
      expect(roomCatalog.controls.every((control) =>
        control.authority_state === "blocked_pending_contract",
      )).toBe(true);
      expect(roomCatalog.mcp_bindings).toEqual([]);

      const releasedFloorResult = await connection.client.callTool({
        name: "helix_public_ui_catalog",
        arguments: {
          surface_id: "helix.ask.shared_live_room",
          authority_state: "route_owned",
        },
      });
      const routeOwnedCatalog = releasedFloorResult.structuredContent as {
          controls: Array<Record<string, unknown>>;
          mcp_bindings: Array<Record<string, unknown>>;
        };
      expect(routeOwnedCatalog.controls).toEqual([
        expect.objectContaining({
          control_id: "helix.ask.shared_live_room.shared-live-room-player-embodiment-panel.void-emergency-stop",
          route_contract_id: "environment.action_authority.revoke",
          authority_state: "route_owned",
        }),
        expect.objectContaining({
          control_id: "helix.ask.shared_live_room.shared-live-room-runtime-panel.take-speaking-floor",
          route_contract_id: "room.floor.acquire",
          authority_state: "route_owned",
        }),
        expect.objectContaining({
          control_id: "helix.ask.shared_live_room.shared-live-room-runtime-panel.release-speaking-floor",
          route_contract_id: "room.floor.release",
          authority_state: "route_owned",
        }),
      ]);
      expect(routeOwnedCatalog.mcp_bindings).toHaveLength(10);
      expect(routeOwnedCatalog.mcp_bindings).toEqual(expect.arrayContaining([
        expect.objectContaining({
          tool_name: "helix_room_create",
          capability_id: "room.create",
          control_ids: [
            "helix.ask.shared_live_room.create_room_form",
            "helix.ask.shared_live_room.room_title_input",
            "helix.ask.shared_live_room.create_room",
          ],
          pre_transition_behavior: "deny_full_mcp_transition_required",
          post_transition_behavior: "execute_governed_handler",
        }),
        expect.objectContaining({
          tool_name: "helix_room_consent_grant",
          requires_signed_delegation: true,
        }),
        expect.objectContaining({
          tool_name: "helix_environment_action_authority_revoke",
          capability_id: "environment.action_authority.revoke",
          control_ids: [
            "helix.ask.shared_live_room.shared-live-room-player-embodiment-panel.void-emergency-stop",
          ],
          required_scopes: ["helix.rooms.read", "helix.environment.action.write"],
          mutating: true,
          requires_signed_delegation: false,
          assistant_answer: false,
          terminal_eligible: false,
        }),
      ]));
    } finally {
      await connection.close();
    }
  });

  it("fails closed without the read scope", async () => {
    const connection = await connect([]);
    try {
      const result = await connection.client.callTool({
        name: "helix_public_ui_catalog",
        arguments: {},
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("insufficient_scope");
    } finally {
      await connection.close();
    }
  });

  it("inspects ordered catalog links under read scope without issuing actions or exposing locked IDs", async () => {
    const name = "helix_workstation_capability_list";
    const connection = await connect([HELIX_AGENT_RUN_READ_SCOPE]);
    const classify = "scientific-calculator.classify_expression";
    const solve = "scientific-calculator.solve_expression";
    try {
      const list = await connection.client.listTools();
      expect(list.tools.find(t => t.name === name)?.inputSchema.properties).toHaveProperty("sequence");
      expect(list.tools.find(t => t.name === name)?.inputSchema.properties).toHaveProperty("connections");
      const inspect = (sequence: string[]) => connection.client.callTool({ name, arguments: { sequence } });
      const result = await inspect(["docs.search", classify, solve, "moral-graph.reflect_context"]);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        schema: "helix.workstation_capability_sequence.v1", executed: false, authority_granted: false,
        steps: [
          { step: 1, inputs: [] },
          { step: 2, inputs: expect.arrayContaining([{ kind: "text_evidence", from_steps: [1] }]) },
          { step: 3, inputs: expect.arrayContaining([
            { kind: "calculator_expression_template", from_steps: [2] },
            { kind: "numeric_value_evidence", from_steps: [1] },
          ]) },
          { step: 4, outputs: ["claim_boundary", "source_ref"] },
        ],
        unmatched_inputs: expect.arrayContaining([expect.objectContaining({
          kind: "bound_calculator_expression",
          producer_examples: expect.arrayContaining(["scientific-calculator.bind_variables"]),
        })]),
      });
      expect(JSON.stringify(result)).not.toMatch(/input_schema|locked_capabilities|approval_token/);
      const reversed = await inspect([solve, classify]);
      expect(reversed.structuredContent).toMatchObject({
        steps: [{ inputs: expect.arrayContaining([{ kind: "calculator_expression_template", from_steps: [] }]) }, {}],
      });
      const catalog = await connection.client.callTool({ name, arguments: {} });
      const { locked_capabilities } = catalog.structuredContent as { locked_capabilities: {capability_id: string}[] };
      const locked = locked_capabilities[0].capability_id;
      const connections = {from:"text_evidence",to:"calculator_result"};
      const choices = await connection.client.callTool({name,arguments:{connections}});
      expect(choices.structuredContent).toMatchObject({
        distance:2,executed:false,authority_granted:false,links:expect.arrayContaining([
          expect.objectContaining({step:1,capability_id:classify}),
          expect.objectContaining({step:2,capability_id:solve}),
        ]),
      });
      expect(JSON.stringify(choices)).not.toContain(locked);
      expect(JSON.stringify(choices)).not.toMatch(/input_schema|locked_capabilities|approval_token/);
      const deps=await connection.client.callTool({name,arguments:{connections:{
        available:["calculator_expression_template","numeric_value_evidence","source_ref"],to:"bound_calculator_expression"}}});
      expect(deps.structuredContent).toMatchObject({distance:1,match:"all_declared_inputs",authority_granted:false,
        links:expect.arrayContaining([expect.objectContaining({capability_id:"scientific-calculator.bind_variables"})])});
      expect(JSON.stringify(deps)).not.toContain(locked);
      const blocked={available:["calculator_expression_template","numeric_value_evidence"],to:"calculator_result",
        exclude:["scientific-calculator.read_visible_result","scientific-calculator.bind_variables"]};
      const gap=await connection.client.callTool({name,arguments:{connections:blocked}});
      expect(gap.structuredContent).toMatchObject({distance:null,links:[],executed:false,authority_granted:false,
        single_input_options:{total:1,examples:[{kind:"bound_calculator_expression",stages_if_supplied:1}]}});
      expect(JSON.stringify(gap)).not.toContain(locked);
      const supplied=await connection.client.callTool({name,arguments:{connections:{...blocked,
        available:[...blocked.available,"bound_calculator_expression"]}}});
      expect(supplied.structuredContent).toMatchObject({distance:1,executed:false});
      expect((await connection.client.callTool({name,arguments:{connections:{...connections,available:[]}}})).isError).toBe(true);
      expect((await connection.client.callTool({name,arguments:{connections,sequence:[solve]}})).isError).toBe(true);
      for (const id of [locked, "not.registered"]) {
        const denied = await inspect([solve, id]);
        expect(denied.isError).toBe(true);
        expect(JSON.stringify(denied)).not.toContain(id);
        expect(JSON.stringify(denied)).not.toContain(solve);
      }
    } finally {
      await connection.close();
    }
    const withoutRead = await connect([HELIX_SHARED_LIVE_ROOM_READ_SCOPE]);
    try {
      const denied = await withoutRead.client.callTool({ name, arguments: { sequence: [solve] } });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).toContain("insufficient_scope");
      const hidden = await withoutRead.client.callTool({name,arguments:{connections:{from:"text_evidence",to:"calculator_result"}}});
      expect(hidden.isError).toBe(true);
      expect(JSON.stringify(hidden)).not.toContain(solve);
      const deniedInputs=await withoutRead.client.callTool({name,arguments:{connections:{available:[],to:"calculator_result"}}});
      expect(deniedInputs.isError).toBe(true);
      expect(JSON.stringify(deniedInputs)).not.toContain(solve);
    } finally {
      await withoutRead.close();
    }
  });

  it("discovers account-allowlisted workstation capabilities and invokes them through the gateway", async () => {
    const connection = await connect([
      HELIX_AGENT_RUN_READ_SCOPE,
      HELIX_AGENT_RUN_WRITE_SCOPE,
    ]);
    try {
      const listed = await connection.client.listTools();
      const listTool = listed.tools.find((candidate) =>
        candidate.name === "helix_workstation_capability_list",
      ) as ((typeof listed.tools)[number] & { _meta?: Record<string, unknown> }) | undefined;
      const callTool = listed.tools.find((candidate) =>
        candidate.name === "helix_workstation_capability_call",
      ) as ((typeof listed.tools)[number] & { _meta?: Record<string, unknown> }) | undefined;
      expect(listTool?._meta?.securitySchemes).toEqual([
        { type: "oauth2", scopes: [HELIX_AGENT_RUN_READ_SCOPE] },
      ]);
      expect(callTool?._meta?.securitySchemes).toEqual([
        { type: "oauth2", scopes: [HELIX_AGENT_RUN_WRITE_SCOPE] },
      ]);

      const catalogResult = await connection.client.callTool({
        name: "helix_workstation_capability_list",
        arguments: {},
      });
      expect(catalogResult.isError, JSON.stringify(catalogResult)).not.toBe(true);
      const catalog = catalogResult.structuredContent as {
        account_type: string;
        capabilities: Array<{ capability_id: string; input_schema: unknown }>;
        locked_capabilities: Array<{ capability_id: string }>;
      };
      expect(catalog.account_type).toBe("user");
      expect(catalog.capabilities).toEqual(expect.arrayContaining([
        expect.objectContaining({
          capability_id: "scientific-calculator.solve_expression",
          input_schema: expect.objectContaining({ required: ["expression"] }),
        }),
        expect.objectContaining({ capability_id: "workstation.open_panel" }),
      ]));
      expect(catalog.capabilities.map((capability) => capability.capability_id))
        .toContain("live_env.request_interim_voice_callout");
      expect(catalog.locked_capabilities.map((capability) => capability.capability_id))
        .not.toContain("live_env.request_interim_voice_callout");

      // Use actual evidence from the first read through the existing, separately
      // scoped invocation tool. The discovery response cannot supply arguments.
      const alternatives = await connection.client.callTool({
        name: "helix_workstation_capability_list",
        arguments: { mode:"read",connections:{from:"text_evidence",to:"calculator_result"} },
      });
      const {links:options} = alternatives.structuredContent as {
        links: {step:number; capability_id:string; via_inputs:string[]; via_outputs:string[]}[];
      };
      const type = "calculator_expression_template";
      const sequence = [
        options.find(row=>row.step===1 && row.via_outputs.includes(type))?.capability_id,
        options.find(row=>row.step===2 && row.via_inputs.includes(type) &&
          row.capability_id==="scientific-calculator.solve_expression")?.capability_id,
      ];
      expect(sequence).toEqual(["scientific-calculator.classify_expression","scientific-calculator.solve_expression"]);
      const links = await connection.client.callTool({
        name: "helix_workstation_capability_list", arguments: { sequence },
      });
      expect(links.structuredContent).toMatchObject({
        executed:false, steps:[{capability_id:sequence[0]}, {capability_id:sequence[1],
          inputs:expect.arrayContaining([{kind:"calculator_expression_template",from_steps:[1]}])}],
      });
      const classified = await connection.client.callTool({
        name: "helix_workstation_capability_call",
        arguments: { capability_id: sequence[0], arguments: { expression: "2 + 2 * 3" }, mode: "read" },
      });
      expect(classified.structuredContent).toMatchObject({ok:true,observation_packet:{status:"succeeded"}});
      const { expression } = (classified.structuredContent as {observation:{expression:string}}).observation;
      const allowedCall = await connection.client.callTool({
        name: "helix_workstation_capability_call",
        arguments: {
          capability_id: sequence[1],
          arguments: { expression },
          mode: "read",
        },
      });
      expect(allowedCall.isError, JSON.stringify(allowedCall)).not.toBe(true);
      expect(allowedCall.structuredContent).toMatchObject({
        schema: "helix.workstation_tool_gateway.call_result.v1",
        capability_id: "scientific-calculator.solve_expression",
        observation: { expression: "2 + 2 * 3", result: "8" },
        assistant_answer: false,
        raw_content_included: false,
      });
    } finally {
      await connection.close();
    }
  });

  it("rejects locked panel targets and caller-supplied identity fields", async () => {
    const connection = await connect([
      HELIX_AGENT_RUN_READ_SCOPE,
      HELIX_AGENT_RUN_WRITE_SCOPE,
    ]);
    try {
      const lockedPanel = await connection.client.callTool({
        name: "helix_workstation_capability_call",
        arguments: {
          capability_id: "workstation.open_panel",
          arguments: { panel_id: "code-admin" },
          mode: "act",
        },
      });
      expect(lockedPanel.isError, JSON.stringify(lockedPanel)).not.toBe(true);
      expect(lockedPanel.structuredContent).toMatchObject({
        schema: "helix.workstation_tool_gateway.account_policy_blocked.v1",
        capability_id: "workstation.open_panel",
        error: "account_policy_blocked",
        blocked_reason: "panel_locked_by_account_policy",
        assistant_answer: false,
      });

      const spoofedIdentity = await connection.client.callTool({
        name: "helix_workstation_capability_call",
        arguments: {
          capability_id: "scientific-calculator.solve_expression",
          arguments: { expression: "2 + 2" },
          account_profile_id: "profile:other-user",
          session_id: "session:other-user",
          turn_id: "forged-turn",
        },
      });
      expect(spoofedIdentity.isError).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("requires the write scope for workstation capability calls", async () => {
    const connection = await connect([HELIX_AGENT_RUN_READ_SCOPE]);
    try {
      const result = await connection.client.callTool({
        name: "helix_workstation_capability_call",
        arguments: {
          capability_id: "scientific-calculator.solve_expression",
          arguments: { expression: "2 + 2" },
          mode: "read",
        },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: "insufficient_scope" });
    } finally {
      await connection.close();
    }
  });
});
