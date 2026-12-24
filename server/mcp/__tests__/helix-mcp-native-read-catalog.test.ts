import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {gzipSync} from 'node:zlib';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HELIX_DEVELOPER_ACCOUNT_POLICY, HELIX_USER_ACCOUNT_POLICY } from "@shared/helix-account-session";
import { SOLAR_RESEARCH_READ_SCOPE } from "@shared/solar-research-mcp";
import { HELIX_PERSONAL_MCP_FULL_HARNESS_SCOPES,
  HELIX_PERSONAL_MCP_P1_SCOPES } from "@shared/personal-mcp-p1-scopes";
import { HELIX_AGENT_RUN_READ_SCOPE } from "@shared/contracts/helix-agent-api.v1";
import { HELIX_DESKTOP_MCP_ISSUER } from "../../auth/helix-desktop-mcp-identity";
import type { HelixAgentApiPrincipal } from "../../services/helix-agent-api/types";
import { HelixLocalSupervisorCoordinationStore } from
  "../../services/local-supervisor/local-supervisor-coordination";
import { HelixReasoningTaskBindingStore } from
  "../../services/local-supervisor/reasoning-task-binding-store";
import { createHelixMcpServer } from "../helix-mcp-server";
import { SharedLiveRoomControlService } from
  "../../services/shared-live-room-control/service";
import {acquireSolarMagneticArchiveProduct} from '../../services/solar-research/magnetic-archive-acquisition';
import * as previewActivity from "../../services/helix-ask/window-preview-activity";
import { WINDOW_PREVIEW_CEPHEID_BADGE } from "@shared/window-preview-view";

function principal(accountType: "developer" | "user" = "developer"): HelixAgentApiPrincipal {
  const policy = accountType === "developer" ? HELIX_DEVELOPER_ACCOUNT_POLICY : HELIX_USER_ACCOUNT_POLICY;
  const now = new Date().toISOString();
  const profile = { profile_id: "native-read-profile", display_name: "Fixture", email: null,
    auth_mode: "web_auth" as const, account_type: accountType, provider: "external_oauth" as const,
    provider_alias: "test", provider_subject: "native-read-profile", picture_url: null, created_at: now, updated_at: now };
  return { issuer: HELIX_DESKTOP_MCP_ISSUER, subjectId: profile.profile_id, accountProfileId: profile.profile_id,
    tenantId: "native-read-tenant", accountType, trustedDeveloperProfile: accountType === "developer",
    mcpClientRef: `mcp_client:native_desktop:${"a".repeat(64)}`, oauthClientRef: null,
    scopes: new Set([SOLAR_RESEARCH_READ_SCOPE]), tokenExpiresAt: null,
    accountContext: { profile_id: profile.profile_id, session_id: "account_session:native-read-test", trusted_account_session: true,
      account_policy: policy, account_session: { schema: "helix.account_session.v1", session_id: "account_session:native-read-test",
        profile, account_policy: policy, status: "active", memory_scope: "profile", created_at: now, updated_at: now } } };
}
async function connect(actor = principal(), personalMcpToolTrustReader?: () => Promise<boolean | void>,
  localSupervisorStores?: Pick<Parameters<typeof createHelixMcpServer>[0],
    "localSupervisorCoordinationStore" | "reasoningTaskBindingStore" |
    "roomControlService">) {
  const read = vi.fn(async () => null);
  const readCatalog = vi.fn(async (owner) => ({ owner, catalog: { schemaVersion: "solar-package-catalog/1",
    offset: 0, totalPackages: 0, nextOffset: null, order: "package_id_lexicographic",
    scientificAdmission: false, scienceRunAllowed: false, packages: [] } }));
  const put = vi.fn(async () => {});
  const server = createHelixMcpServer({ principal: actor, solarResearchRecordReader: {read},
    solarResearchPackageReader: {read, readCatalog},solarMagneticBundleReader:{read},
    mcpEvidenceObservationStore: {put, get: vi.fn()}, personalMcpToolTrustReader,
    ...localSupervisorStores });
  const client = new Client({name: "native-read-fixture", version: "1"});
  const [a,b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
  return {client, read, readCatalog, put, close: async () => { await client.close(); await server.close(); }};
}
const names = ["helix_solar_research_comparison_get", "helix_solar_research_package_get", "helix_solar_research_package_list",
  "helix_solar_magnetic_bundle_get", "helix_solar_sphere_scene_get",
  "helix_solar_magnetic_globe_inspect",
  "helix_solar_magnetic_archive_search",
  "helix_solar_magnetic_acquisition_get",
  "helix_public_ui_catalog", "helix_evidence_observation_get"];
async function catalog(client: Client) {
  return (await client.request({method: "tools/list"}, z.object({tools: z.array(z.object({name:z.string(),
    securitySchemes:z.unknown().optional(), _meta:z.record(z.unknown()).optional()}).passthrough())}))).tools;
}
async function allToolNames(client: Client): Promise<string[]> {
  const names: string[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    names.push(...page.tools.map((tool) => tool.name));
    cursor = page.nextCursor;
    if (cursor) {
      expect(cursors.has(cursor)).toBe(false);
      cursors.add(cursor);
    }
    expect(cursors.size).toBeLessThan(20);
  } while (cursor);
  expect(cursors.size).toBeGreaterThan(0);
  expect(new Set(names).size).toBe(names.length);
  return names.sort();
}
function personalPrincipal(): HelixAgentApiPrincipal {
  const actor = principal("user");
  actor.issuer = "casimirbot:personal-local";
  actor.mcpClientRef = `personal_mcp:sha256:${"a".repeat(64)}`;
  actor.tokenExpiresAt = new Date(Date.now() + 60_000).toISOString();
  actor.accountContext.session_id = null;
  actor.accountContext.account_session = null;
  actor.accountContext.trusted_account_session = false;
  return actor;
}
const developerOnlyMcpTools = {
  "Civilization evidence and route research remain in the developer research lane pending source, cost, and claim review": [
    "helix_civilization_boundary_evidence",
    "helix_civilization_boundary_line_evidence",
    "helix_civilization_comtrade_pair_evidence",
    "helix_civilization_corridor_scale_batch",
    "helix_civilization_corridor_scale_network",
    "helix_civilization_corridor_scale_path_batch",
    "helix_civilization_corridor_scale_path_ledger",
    "helix_civilization_corridor_scale_path_receipt_chain",
    "helix_civilization_corridor_scale_path_screen",
    "helix_civilization_corridor_scale_plan",
    "helix_civilization_corridor_scale_window",
    "helix_civilization_diplomatic_corridor_packet",
    "helix_civilization_geospatial_evidence",
    "helix_civilization_hydrography_evidence",
    "helix_civilization_infrastructure_evidence",
    "helix_civilization_issue_comparison",
    "helix_civilization_lakes_evidence",
    "helix_civilization_mapped_option_reasoning_brief",
    "helix_civilization_mapped_path_option_review",
    "helix_civilization_maritime_endpoint",
    "helix_civilization_natural_alert_evidence",
    "helix_civilization_noaa_global_relief_evidence",
    "helix_civilization_noaa_water_level_evidence",
    "helix_civilization_pair_glance",
    "helix_civilization_port_candidates",
    "helix_civilization_proposed_corridor_screen",
    "helix_civilization_ramsar_sites_area",
    "helix_civilization_relationship_network",
    "helix_civilization_route_options",
    "helix_civilization_scenario_comparison",
    "helix_civilization_scenario_reasoning_brief",
    "helix_civilization_unga81_country_evidence",
    "helix_civilization_unga81_coverage_ledger",
    "helix_civilization_unga81_pair_evidence",
    "helix_civilization_unga81_pair_review_leads",
    "helix_civilization_unga81_pair_topic_passages",
    "helix_civilization_unga81_provisional_segment",
    "helix_civilization_unga81_submitted_page",
    "helix_civilization_unga81_submitted_page_batch",
    "helix_civilization_unga81_submitted_page_leads",
    "helix_civilization_unga81_topic_leads",
    "helix_civilization_world_port_index",
  ],
  "SpaceEngine diagnostics inspect a local installation or prepare unqualified staging artifacts": [
    "helix_spaceengine_darkmatter_bundle_preview",
    "helix_spaceengine_darkmatter_stage_plan",
    "helix_spaceengine_installation_inspect",
    "helix_spaceengine_octree_debug_preview",
    "helix_spaceengine_scene_preview",
    "helix_spaceengine_solar_bundle_preview",
    "helix_spaceengine_solar_scene_preview",
    "helix_spaceengine_solar_stage_plan",
  ],
  "NHM2 archived diagnostic and theory components require a separate proof-lane release decision": [
    "helix_nhm2_canonical_solve_evidence",
    "helix_nhm2_research_replay",
    "helix_nhm2_flight_proposal",
    "helix_nhm2_theory_component",
  ],
  "Yb-171 theory proposal reader remains an unqualified experimental research tool": [
    "helix_yb171_clock_theory_proposal",
  ],
  "Realtime Texture Pack requires an attended developer capture and overlay lease": [
    "helix_realtime_texture_pack_inspect",
    "helix_realtime_texture_pack_control",
    "helix_realtime_texture_pack_visual_direction_control",
  ],
  "Surface Registry diagnostics and leased HUD controls remain in the hidden developer workspace": [
    "helix_surface_list",
    "helix_surface_inspect",
    "helix_surface_prepare_panel_route",
    "helix_surface_configure",
    "helix_surface_blank",
    "helix_surface_release",
  ],
  "Visual Sequence evidence reads require a developer chat binding and research grant": [
    "helix_visual_sequence_list",
    "helix_visual_sequence_inspect_manifest",
    "helix_visual_sequence_get_contact_sheet",
    "helix_visual_sequence_get_frames",
  ],
  "Minecraft workstation launch remains a trusted developer-device lifecycle operation": [
    "helix_minecraft_local_lifecycle_launch",
  ],
} as const;
function supervisorStores() {
  const localSupervisorCoordinationStore = new HelixLocalSupervisorCoordinationStore(
    "service_instance:native-catalog-parity");
  return { localSupervisorCoordinationStore,
    reasoningTaskBindingStore: new HelixReasoningTaskBindingStore(
      localSupervisorCoordinationStore),
  };
}
describe("native read-only tool authentication declarations", () => {
  it("discovers the paired Discord command request only with the exact-task store", async () => {
    const actor = personalPrincipal();
    actor.scopes = new Set(HELIX_PERSONAL_MCP_FULL_HARNESS_SCOPES);
    const listed = async (client: Client) => {
      const names: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        names.push(...page.tools.map(tool => tool.name));
        cursor = page.nextCursor;
      } while (cursor);
      return names;
    };
    const without = await connect(actor, async () => true);
    try {
      const tools = await listed(without.client);
      expect(tools).not.toContain(
        "helix_discord_paired_world_command_request");
      expect(tools).not.toContain(
        "helix_discord_paired_world_command_observation_read");
      expect(tools).not.toContain(
        "helix_native_reviewed_world_command_request");
      expect(tools).not.toContain(
        "helix_native_reviewed_world_command_catalog");
      expect(tools).not.toContain(
        "helix_native_reviewed_world_block_after_command_read");
      expect(tools).not.toContain(
        "helix_native_reviewed_world_command_report_submit");
      expect(tools).not.toContain(
        "helix_discord_paired_world_command_catalog");
      expect(tools).not.toContain(
        "helix_discord_paired_world_command_result_delivery_read");
      expect(tools).not.toContain(
        "helix_discord_minecraft_companion_checkpoint_read");
      expect(tools).not.toContain(
        "helix_discord_companion_pending_read");
      expect(tools).not.toContain(
        "helix_discord_companion_speech_claim");
    } finally { await without.close(); }
    const withTask = await connect(actor, async () => true, supervisorStores());
    try {
      const tools = await listed(withTask.client);
      expect(tools).toContain(
        "helix_discord_paired_world_command_request");
      expect(tools).toContain(
        "helix_discord_paired_world_command_observation_read");
      expect(tools).toContain(
        "helix_native_reviewed_world_command_request");
      expect(tools).toContain(
        "helix_native_reviewed_world_command_catalog");
      expect(tools).toContain(
        "helix_native_reviewed_world_block_after_command_read");
      expect(tools).toContain(
        "helix_native_reviewed_world_command_report_submit");
      expect(tools).toContain(
        "helix_discord_paired_world_command_catalog");
      expect(tools).toContain(
        "helix_discord_paired_world_command_result_delivery_read");
      expect(tools).toContain(
        "helix_discord_minecraft_companion_checkpoint_read");
      expect(tools).toContain(
        "helix_discord_companion_pending_read");
      expect(tools).toContain(
        "helix_discord_companion_speech_claim");
    } finally { await withTask.close(); }
  });
  it("rechecks personal room admission on each call of one open connection", async () => {
    const actor = personalPrincipal();
    actor.scopes = new Set(HELIX_PERSONAL_MCP_FULL_HARNESS_SCOPES);
    let eligible = false;
    const trust = vi.fn(async () => eligible);
    const listRooms = vi.fn(async () => []);
    const connection = await connect(actor, trust, {
      roomControlService: new SharedLiveRoomControlService({
        domainStore: { listRooms },
      }),
    });
    try {
      const call = () => connection.client.callTool({ name: "helix_room_list", arguments: {} });
      const denied = await call();
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).toContain("account_policy_blocked");
      expect(listRooms).not.toHaveBeenCalled();
      eligible = true;
      const admitted = await call();
      expect(admitted.isError).not.toBe(true);
      expect(listRooms).toHaveBeenCalledTimes(1);
      eligible = false;
      const revoked = await call();
      expect(revoked.isError).toBe(true);
      expect(JSON.stringify(revoked)).toContain("account_policy_blocked");
      expect(listRooms).toHaveBeenCalledTimes(1);
      expect(trust).toHaveBeenCalledTimes(3);
    } finally { await connection.close(); }
  });
  it("keeps overlapping personal room decisions isolated on one connection", async () => {
    const actor = personalPrincipal();
    actor.scopes = new Set(HELIX_PERSONAL_MCP_FULL_HARNESS_SCOPES);
    let eligible = true;
    const trust = vi.fn(async () => eligible);
    let entered!: () => void;
    const roomReadEntered = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const roomReadReleased = new Promise<void>(resolve => { release = resolve; });
    const listRooms = vi.fn(async () => {
      entered();
      await roomReadReleased;
      return [];
    });
    const connection = await connect(actor, trust, {
      roomControlService: new SharedLiveRoomControlService({
        domainStore: { listRooms },
      }),
    });
    try {
      const admittedCall = connection.client.callTool({ name: "helix_room_list", arguments: {} });
      await roomReadEntered;
      eligible = false;
      const denied = await connection.client.callTool({ name: "helix_room_list", arguments: {} });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).toContain("account_policy_blocked");
      expect(listRooms).toHaveBeenCalledTimes(1);
      release();
      expect((await admittedCall).isError).not.toBe(true);
      expect(trust).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await connection.close();
    }
  });
  it("rechecks personal trust at tool entry before an owner read", async () => {
    let approved = false;
    const trust = vi.fn(async () => {
      if (!approved) throw new Error("personal_mcp_approval_required");
    });
    const s = await connect(personalPrincipal(), trust);
    try {
      const denied = await s.client.callTool({
        name: "helix_solar_research_package_list", arguments: {},
      });
      expect(denied.isError).toBe(true);
      expect(s.readCatalog).not.toHaveBeenCalled();
      approved = true;
      const admitted = await s.client.callTool({
        name: "helix_solar_research_package_list", arguments: {},
      });
      expect(admitted.isError).not.toBe(true);
      expect(s.readCatalog).toHaveBeenCalledTimes(1);
      expect(trust).toHaveBeenCalledTimes(2);
    } finally { await s.close(); }
  });
  it("declares no second OAuth login for an admitted personal principal without weakening scope checks", async () => {
    const actor = personalPrincipal();
    actor.scopes = new Set();
    const s = await connect(actor);
    try {
      const tools = await catalog(s.client);
      for (const name of ["helix_run_start", "helix_solar_research_package_list"]) {
        const tool = tools.find(item => item.name === name);
        expect(tool?.securitySchemes, name).toEqual([{ type: "noauth" }]);
        expect(tool?._meta?.securitySchemes, name).toEqual([{ type: "noauth" }]);
      }
      const result = await s.client.callTool({ name: "helix_solar_research_package_list", arguments: {} });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("insufficient_scope");
      expect(JSON.stringify(result)).toContain("fresh CasimirBot approval");
      expect((result as { _meta?: Record<string, unknown> })._meta?.["mcp/www_authenticate"])
        .toBeUndefined();
      expect(s.readCatalog).not.toHaveBeenCalled();
      expect(s.put).not.toHaveBeenCalled();
    } finally { await s.close(); }
  });
  it.each(["invalid client fingerprint", "expired grant", "developer policy"]) (
    "does not declare personal-local transport authentication for %s", async kind => {
      const actor = personalPrincipal();
      if (kind === "invalid client fingerprint") actor.mcpClientRef = "personal_mcp:sha256:invalid";
      if (kind === "expired grant") actor.tokenExpiresAt = new Date(Date.now() - 1_000).toISOString();
      if (kind === "developer policy") actor.accountContext.account_policy = HELIX_DEVELOPER_ACCOUNT_POLICY;
      const s = await connect(actor);
      try {
        const tools = await catalog(s.client);
        expect(tools.find(tool => tool.name === "helix_run_start")?.securitySchemes)
          .toMatchObject([{ type: "oauth2" }]);
        if (kind !== "developer policy") {
          actor.scopes = new Set();
          const denied = await s.client.callTool({ name: "helix_solar_research_package_list", arguments: {} });
          expect((denied as { _meta?: Record<string, unknown> })._meta?.["mcp/www_authenticate"])
            .toBeDefined();
        }
      } finally { await s.close(); }
    },
  );
  it("keeps ordinary native tool names at developer parity except named research exceptions", async () => {
    vi.stubEnv("HELIX_MCP_TOOL_LIST_PAGE_BYTES", "240000");
    const stores = supervisorStores();
    const developer = await connect(principal("developer"), undefined, stores);
    const user = await connect(principal("user"), undefined, stores);
    try {
      const developerNames = await allToolNames(developer.client);
      const userNames = await allToolNames(user.client);
      const exceptions = Object.entries(developerOnlyMcpTools)
        .flatMap(([reason, names]) => names.map((name) => ({ name, reason })));
      expect(exceptions.every(({ reason }) => reason.trim().length > 0)).toBe(true);
      const exceptionNames = exceptions.map(({ name }) => name).sort();
      expect(new Set(exceptionNames).size).toBe(exceptionNames.length);
      expect(developerNames.filter((name) => !userNames.includes(name))).toEqual(exceptionNames);
      expect(userNames).toEqual(developerNames.filter((name) => !exceptionNames.includes(name)));
    } finally {
      await user.close();
      await developer.close();
      vi.unstubAllEnvs();
    }
  }, 20_000);
  it("allows an ordinary account to use bounded theory reads only with its read scope", async () => {
    vi.stubEnv("HELIX_MCP_TOOL_LIST_PAGE_BYTES", "240000");
    const actor = principal("user");
    const s = await connect(actor);
    try {
      const names = await allToolNames(s.client);
      expect(names).toContain("helix_theory_reflection_directory");
      expect(names).toContain("helix_theory_monomial_proposals");
      const query = { badgeId: "gp.bulk.long_wavelength_sound_speed" };
      for (const name of ["helix_theory_reflection_directory", "helix_theory_monomial_proposals"]) {
        const denied = await s.client.callTool({ name, arguments: query });
        expect(denied.isError, name).toBe(true);
        expect(JSON.stringify(denied), name).toContain("insufficient_scope");
      }
      actor.scopes.add(HELIX_AGENT_RUN_READ_SCOPE);
      const reflected = await s.client.callTool({ name: "helix_theory_reflection_directory", arguments: query });
      expect(reflected.isError).not.toBe(true);
      expect(JSON.stringify(reflected)).toContain("concept_locator_and_calculator_directory_not_evidence");
      const proposed = await s.client.callTool({ name: "helix_theory_monomial_proposals", arguments: query });
      expect(proposed.isError).not.toBe(true);
      expect(JSON.stringify(proposed)).toContain("bounded_algebraic_candidates_not_graph_edges_or_empirical_results");
    } finally {
      await s.close();
      vi.unstubAllEnvs();
    }
  });
  it("adds only the two paired workstation panel tools to the ordinary-user P1 catalog", async () => {
    vi.stubEnv("HELIX_MCP_TOOL_LIST_PAGE_BYTES", "240000");
    const stores = supervisorStores();
    const ordinary = await connect(principal("user"), undefined, stores);
    const personal = await connect(personalPrincipal(), undefined, stores);
    try {
      const ordinaryNames = await allToolNames(ordinary.client);
      const personalNames = await allToolNames(personal.client);
      // Only the personal-local grant can bind panel work to a task on this device.
      const pairedPanelNames = ["helix_workstation_panel_prepare", "helix_workstation_panel_read"];
      for (const name of pairedPanelNames) expect(ordinaryNames).not.toContain(name);
      expect(personalNames).toEqual([...ordinaryNames, ...pairedPanelNames].sort());
      expect(personalNames).toContain("helix_agent_setup_resume_exact_task");
      expect(personalNames).toContain("helix_discord_paired_room_reservation_renew");
      expect(personalNames).toContain("helix_public_ui_catalog");
      expect((await personal.client.listTools()).tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
        "helix_window_preview_activity_read", "helix_window_preview_view_publish",
      ]));
    } finally {
      await personal.close();
      await ordinary.close();
      vi.unstubAllEnvs();
    }
  });
  it("projects a real Cepheid tool result through the authenticated Personal MCP path", async () => {
    const actor = personalPrincipal();
    actor.scopes.add(HELIX_AGENT_RUN_READ_SCOPE);
    const record = vi.spyOn(previewActivity, "recordPreviewTheoryReflection").mockResolvedValue(undefined);
    const connection = await connect(actor, async () => {});
    try {
      const reflected = await connection.client.callTool({
        name: "helix_theory_reflection_directory", arguments: { badgeId: WINDOW_PREVIEW_CEPHEID_BADGE },
      });
      expect(reflected.isError).not.toBe(true);
      expect(reflected.structuredContent).toMatchObject({
        matches: expect.arrayContaining([expect.objectContaining({ id: WINDOW_PREVIEW_CEPHEID_BADGE })]),
      });
      expect(record).toHaveBeenCalledWith(actor.accountProfileId, expect.arrayContaining([
        expect.objectContaining({ id: WINDOW_PREVIEW_CEPHEID_BADGE }),
      ]));
    } finally {
      await connection.close();
      record.mockRestore();
    }
  });
  it("admits the personal P1 setup read only with current native trust", async () => {
    const actor = personalPrincipal();
    actor.scopes = new Set(HELIX_PERSONAL_MCP_P1_SCOPES);
    let current = false;
    const trust = vi.fn(async () => {
      if (!current) throw new Error("personal_mcp_approval_required");
    });
    const connection = await connect(actor, trust, supervisorStores());
    try {
      const denied = await connection.client.callTool({
        name: "helix_agent_setup_procedure", arguments: {},
      });
      expect(denied.isError).toBe(true);
      current = true;
      const admitted = await connection.client.callTool({
        name: "helix_agent_setup_procedure", arguments: {},
      });
      expect(admitted.isError).not.toBe(true);
      expect(admitted.structuredContent).toMatchObject({
        observed: { authenticated_procedure_tool_call: true,
          exact_task_presence: "unknown" },
      });
      expect(trust).toHaveBeenCalledTimes(2);
    } finally { await connection.close(); }
  });
  it("publishes native schemes at both wire locations without changing other tools or executing reads", async () => {
    const s = await connect(); try {
      const tools = await catalog(s.client);
      for (const name of names) {
        const tool = tools.find(t => t.name === name)!;
        expect(tool.securitySchemes, name).toEqual([{type:"noauth"}]);
        expect(tool._meta?.securitySchemes, name).toEqual([{type:"noauth"}]);
      }
      expect(tools.find(t=>t.name === "helix_run_start")?.securitySchemes).toMatchObject([{type:"oauth2"}]);
      expect(tools.find(t=>t.name === "helix_solar_magnetic_globe_show")?.securitySchemes)
        .toMatchObject([{type:"oauth2"}]);
      expect(s.read).not.toHaveBeenCalled(); expect(s.readCatalog).not.toHaveBeenCalled();
    } finally { await s.close(); }
  });
  it("publishes and executes owner-scoped Star Watcher reads for an ordinary native owner", async () => {
    const s = await connect(principal("user")); try {
      const tools = await catalog(s.client);
      for (const name of names) {
        const tool = tools.find(t => t.name === name)!;
        expect(tool.securitySchemes, name).toEqual([{type:"noauth"}]);
        expect(tool._meta?.securitySchemes, name).toEqual([{type:"noauth"}]);
      }
      expect(tools.find(t => t.name === "helix_run_start")?.securitySchemes)
        .toMatchObject([{type:"oauth2"}]);
      const result = await s.client.callTool({name:"helix_solar_research_package_list", arguments:{}});
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({totalPackages:0, packages:[]});
      expect(s.readCatalog.mock.calls[0][0]).toEqual({tenantId:"native-read-tenant", accountProfileId:"native-read-profile"});
      expect(s.put).toHaveBeenCalledOnce();
    } finally { await s.close(); }
  });
  it.each(["oauth", "untrusted", "signed-out", "no-native-client", "user-policy", "stale-session-policy"])("does not declare native access for %s", async kind => {
    const actor = principal();
    if(kind === "oauth") actor.issuer = "https://issuer.example";
    if(kind === "untrusted") actor.accountContext.trusted_account_session = false;
    if(kind === "signed-out") actor.accountContext.account_session!.status = "signed_out";
    if(kind === "no-native-client") actor.mcpClientRef = null;
    if(kind === "user-policy") actor.accountContext.account_policy = HELIX_USER_ACCOUNT_POLICY;
    if(kind === "stale-session-policy") actor.accountContext.account_session!.account_policy = HELIX_USER_ACCOUNT_POLICY;
    const s = await connect(actor); try {
      const tools = await catalog(s.client);
      for (const tool of tools.filter(t=>names.includes(t.name))) expect(tool.securitySchemes).toMatchObject([{type:"oauth2"}]);
    } finally { await s.close(); }
  });
  it("still rejects missing scope before any source read or evidence write", async () => {
    const actor = principal(); actor.scopes.clear(); const s = await connect(actor); try {
      const result = await s.client.callTool({name:"helix_solar_research_package_list", arguments:{}});
      expect(result.isError).toBe(true); expect(JSON.stringify(result)).toContain("insufficient_scope");
      expect(s.readCatalog).not.toHaveBeenCalled(); expect(s.put).not.toHaveBeenCalled();
    } finally { await s.close(); }
  });
  it("rejects an ordinary native owner without solar scope before source access", async () => {
    const actor = principal("user"); actor.scopes.clear(); const s = await connect(actor); try {
      const result = await s.client.callTool({name:"helix_solar_research_package_list", arguments:{}});
      expect(result.isError).toBe(true); expect(JSON.stringify(result)).toContain("insufficient_scope");
      expect(s.readCatalog).not.toHaveBeenCalled(); expect(s.put).not.toHaveBeenCalled();
    } finally { await s.close(); }
  });
  it("returns an empty owner-scoped catalog without inventing data or scientific admission", async () => {
    const s = await connect(); try {
      const result = await s.client.callTool({name:"helix_solar_research_package_list", arguments:{}});
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({totalPackages:0, packages:[], scientificAdmission:false, scienceRunAllowed:false});
      expect(s.readCatalog.mock.calls[0][0]).toEqual({tenantId:"native-read-tenant",accountProfileId:"native-read-profile"});
      expect(s.put).toHaveBeenCalledOnce();
    } finally { await s.close(); }
  });
  it("searches fixed magnetic archive paths through MCP and retains a bounded catalog observation", async () => {
    const today = new Date().toISOString().slice(0,10);
    vi.stubGlobal("fetch",vi.fn(async (url:string) => url.startsWith("https://magmap.nso.edu/")
      ? new Response(`<a href="mrzqs${today.slice(2).replaceAll("-","")}t1200c2316_265.fits.gz">map</a>`,{status:200})
      : new Response(null,{status:404})));
    const s=await connect();try{
      const result=await s.client.callTool({name:"helix_solar_magnetic_archive_search",arguments:{dateUtc:today}});
      expect(result.isError,JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({dateUtc:today,scientificAdmission:false,
        products:[{provider:"nso_gong",qualityStatus:"not_inspected",acquisitionState:"not_downloaded"}],
        mcp_evidence:{capability_id:"helix.solar_research.magnetic_archive.search"}});
      expect(s.put).toHaveBeenCalledOnce();
      expect(s.put.mock.calls[0][0].owner).toEqual({tenantId:"native-read-tenant",accountProfileId:"native-read-profile"});
    }finally{await s.close();vi.unstubAllGlobals();}
  });
  it('reads the exact acquired-byte receipt through owner-scoped MCP without exposing FITS bytes',async()=>{
    const root=await mkdtemp(path.join(os.tmpdir(),'solar-mcp-acquisition-test-'));
    const previous=process.env.SUNPY_CACHE_ROOT;process.env.SUNPY_CACHE_ROOT=root;
    const day=new Date().toISOString().slice(0,10),name=`mrzqs${day.slice(2).replaceAll('-','')}t1200c2316_265.fits.gz`;
    const sourceUrl=`https://magmap.nso.edu/oQR/zqs/${day.slice(0,7).replace('-','')}/mrzqs${day.slice(2).replaceAll('-','')}/${name}`;
    const bytes=gzipSync(Buffer.from('SIMPLE  =                    T'.padEnd(128)));
    try{
      const receipt=await acquireSolarMagneticArchiveProduct({tenantId:'native-read-tenant',accountProfileId:'native-read-profile'},
        {dateUtc:day,provider:'nso_gong',providerRecordKey:name},{env:process.env,
          search:vi.fn(async()=>({providers:[{provider:'nso_gong',status:'available'}],products:[{
            provider:'nso_gong',providerRecordKey:name,kind:'derived_global_radial_map',sourceUrl,
          }]})) as any,
          fetcher:vi.fn(async()=>new Response(bytes,{status:200})) as typeof fetch});
      const s=await connect();try{
        const result=await s.client.callTool({name:'helix_solar_magnetic_acquisition_get',
          arguments:{acquisitionId:receipt.acquisitionId}});
        expect(result.isError,JSON.stringify(result)).not.toBe(true);
        expect(result.structuredContent).toMatchObject({acquisitionId:receipt.acquisitionId,
          sha256:receipt.sha256,scientificAdmission:false,
          mcp_evidence:{capability_id:'helix.solar_research.magnetic_acquisition.inspect'}});
        expect(JSON.stringify(result)).not.toContain(bytes.toString('base64'));
        expect(s.put).toHaveBeenCalledOnce();
      }finally{await s.close();}
    }finally{
      if(previous===undefined)delete process.env.SUNPY_CACHE_ROOT;else process.env.SUNPY_CACHE_ROOT=previous;
      if(path.isAbsolute(root)&&path.dirname(root)===os.tmpdir())await rm(root,{recursive:true,force:false});
    }
  });
  it('preserves the nonzero HMI header flag and claim ceiling in the owner-scoped MCP receipt',async()=>{
    const root=await mkdtemp(path.join(os.tmpdir(),'solar-mcp-hmi-test-'));
    const previous=process.env.SUNPY_CACHE_ROOT;process.env.SUNPY_CACHE_ROOT=root;
    const day=new Date().toISOString().slice(0,10);
    const key=`SunInTime/${day}/fblos.fits`;
    const hmiUrl=`https://suntoday.lmsal.com/sdomedia/SunInTime/${day.replaceAll('-','/')}/fblos.fits`;
    const bytes=Buffer.alloc(5760,0x20);
    const cards=(block:number,lines:string[])=>lines.forEach((line,index)=>bytes.write(line.padEnd(80,' '),block*2880+index*80,'ascii'));
    cards(0,['SIMPLE  = T','NAXIS   = 0','END']);
    cards(1,["XTENSION= 'BINTABLE'",'ZIMAGE  = T',"CONTENT = 'MAGNETOGRAM'",
      "TELESCOP= 'SDO/HMI'","INSTRUME= 'HMI_FRONT2'","BUNIT   = 'Gauss'",
      "CTYPE1  = 'HPLN-TAN'","CTYPE2  = 'HPLT-TAN'",
      `DATE-OBS= '${day}T12:00:00.000'`,'QUALITY = 1024',
      "DRMS_ID = 'lm_jps.m45s_nrt:11120854:magnetogram'",'END']);
    try{
      const receipt=await acquireSolarMagneticArchiveProduct(
        {tenantId:'native-read-tenant',accountProfileId:'native-read-profile'},
        {dateUtc:day,provider:'lmsal_sdo',providerRecordKey:key},{env:process.env,
          search:vi.fn(async()=>({providers:[{provider:'lmsal_sdo',status:'available'}],products:[{
            provider:'lmsal_sdo',providerRecordKey:key,kind:'measured_visible_disk_los',sourceUrl:hmiUrl,
          }]})) as any,
          fetcher:vi.fn(async()=>new Response(bytes,{status:200})) as typeof fetch});
      const s=await connect();try{
        const result=await s.client.callTool({name:'helix_solar_magnetic_acquisition_get',
          arguments:{acquisitionId:receipt.acquisitionId}});
        expect(result.isError,JSON.stringify(result)).not.toBe(true);
        expect(result.structuredContent).toMatchObject({acquisitionId:receipt.acquisitionId,
          provider:'lmsal_sdo',observedAtUtc:`${day}T12:00:00.000Z`,
          qualityStatus:'header_quality_nonzero',hmiHeader:{qualityFlag:1024,
            drmsId:'lm_jps.m45s_nrt:11120854:magnetogram'},
          claimCeiling:'downloaded_bytes_and_header_flag_only_not_validated_field',
          scientificAdmission:false,
          mcp_evidence:{capability_id:'helix.solar_research.magnetic_acquisition.inspect'}});
        expect(JSON.stringify(result)).not.toContain(bytes.toString('base64'));
        expect(s.put).toHaveBeenCalledOnce();
      }finally{await s.close();}
    }finally{
      if(previous===undefined)delete process.env.SUNPY_CACHE_ROOT;else process.env.SUNPY_CACHE_ROOT=previous;
      if(path.isAbsolute(root)&&path.dirname(root)===os.tmpdir())await rm(root,{recursive:true,force:false});
    }
  });
});
