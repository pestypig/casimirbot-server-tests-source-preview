import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { accountSessionRouter } from "../account-session";
import { workstationToolGatewayRouter } from "../agi.workstation-tool-gateway";
import { resetAccountSessionStore } from "../../services/helix-account/account-session-store";
import { realtimeTexturePackHarnessStore } from "../../services/helix-ask/workstation-tool-gateway/realtime-texture-pack-harness-store";
import {
  attendedFalSessionStore,
  FAL_FLUX2_KLEIN_REALTIME_PROVIDER_ID,
  RTP_FAL_APPROVAL_VERSION,
  readAttendedFalReadiness,
} from "../../services/realtime-texture-pack/attended-fal-session";

const app = () => {
  const instance = express();
  instance.use(express.json());
  instance.use("/api/account", accountSessionRouter);
  instance.use("/api/agi", workstationToolGatewayRouter);
  return instance;
};

describe("Realtime Texture Pack harness routes", () => {
  beforeEach(async () => {
    await resetAccountSessionStore();
    realtimeTexturePackHarnessStore.resetForTests();
    attendedFalSessionStore.resetForTests();
  });

  it("rejects no-session public access", async () => {
    await request(app())
      .post("/api/agi/realtime-texture-pack/harness/poll")
      .send({ session_id: "texture-session:forged" })
      .expect(403);
  });

  it("rejects an ordinary account despite an active session", async () => {
    const agent = request.agent(app());
    await agent.post("/api/account/session/sign-in")
      .send({ profile_id: "profile:rtp-route-user", account_type: "user" })
      .expect(200);
    const response = await agent.post("/api/agi/realtime-texture-pack/harness/poll")
      .send({ session_id: "texture-session:user" })
      .expect(403);
    expect(response.body).toMatchObject({
      error: "realtime_texture_pack_developer_session_required",
    });
    expect(realtimeTexturePackHarnessStore.inspect("profile:rtp-route-user").lease_active).toBe(false);
  });

  it("lets a current ordinary owner revoke an old lease without admitting new capture", async () => {
    realtimeTexturePackHarnessStore.renew({ profileId: "profile:rtp-owner", sessionId: "texture-session:owned",
      allowedActions: ["show_overlay"], clientState: { capture_active: true, overlay_visible: true,
        session_status: "streaming" } });
    const owner = request.agent(app());
    await owner.post("/api/account/session/sign-in")
      .send({ profile_id: "profile:rtp-owner", account_type: "user" }).expect(200);
    const other = request.agent(app());
    await other.post("/api/account/session/sign-in")
      .send({ profile_id: "profile:rtp-other", account_type: "user" }).expect(200);
    await request(app()).post("/api/agi/realtime-texture-pack/harness/lease")
      .send({ operation: "disable", session_id: "texture-session:owned" }).expect(403);
    await other.post("/api/agi/realtime-texture-pack/harness/lease")
      .send({ operation: "disable", session_id: "texture-session:owned" }).expect(200);
    expect(realtimeTexturePackHarnessStore.inspect("profile:rtp-owner").lease_active).toBe(true);
    await owner.post("/api/agi/realtime-texture-pack/harness/lease")
      .send({ operation: "disable", session_id: "texture-session:owned" }).expect(200);
    expect(realtimeTexturePackHarnessStore.inspect("profile:rtp-owner").lease_active).toBe(false);
    await owner.post("/api/agi/realtime-texture-pack/harness/poll")
      .send({ session_id: "texture-session:new" }).expect(403);
  });

  it("lets a current ordinary owner stop an old attended provider session only for their profile", async () => {
    attendedFalSessionStore.arm({ profileId: "profile:rtp-owner", sessionId: "texture-session:owned",
      readiness: readAttendedFalReadiness({ runtimeEnabled: true, credentialConfigured: true, sdkAvailable: true }),
      approvalVersion: RTP_FAL_APPROVAL_VERSION, providerId: FAL_FLUX2_KLEIN_REALTIME_PROVIDER_ID,
      durationCapSeconds: 60, requestCap: 60, spendCapUsd: 1,
      externalFrameEgressAcknowledged: true, billableCallsAcknowledged: true });
    const owner = request.agent(app());
    await owner.post("/api/account/session/sign-in")
      .send({ profile_id: "profile:rtp-owner", account_type: "user" }).expect(200);
    const other = request.agent(app());
    await other.post("/api/account/session/sign-in")
      .send({ profile_id: "profile:rtp-other", account_type: "user" }).expect(200);
    await request(app()).post("/api/agi/realtime-texture-pack/fal/session/stop")
      .send({ session_id: "texture-session:owned" }).expect(403);
    await other.post("/api/agi/realtime-texture-pack/fal/session/stop")
      .send({ session_id: "texture-session:owned" }).expect(404);
    expect(attendedFalSessionStore.inspect("profile:rtp-owner")?.status).toBe("armed");
    const stopped = await owner.post("/api/agi/realtime-texture-pack/fal/session/stop")
      .send({ session_id: "texture-session:owned" }).expect(200);
    expect(stopped.body.session).toMatchObject({ status: "cancelled", cancellation_acknowledged: true });
    await owner.post("/api/agi/realtime-texture-pack/fal/session/arm")
      .send({ session_id: "texture-session:new" }).expect(403);
  });

  it("creates and revokes a developer-owned lease without accepting pixels", async () => {
    const agent = request.agent(app());
    await agent.post("/api/account/session/sign-in")
      .send({ profile_id: "profile:rtp-route-developer" })
      .expect(200);
    const enabled = await agent
      .post("/api/agi/realtime-texture-pack/harness/poll")
      .send({
        session_id: "texture-session:route",
        allowed_actions: ["show_overlay", "forged_action"],
        client_state: {
          capture_active: true,
          overlay_visible: false,
          session_status: "streaming",
          projection_image_data_url: "data:image/jpeg;base64,secret",
        },
      })
      .expect(200);
    expect(enabled.body.commands).toEqual([]);
    const projection = realtimeTexturePackHarnessStore.inspect("profile:rtp-route-developer");
    expect(projection.allowed_actions).toEqual(["show_overlay"]);
    expect(projection.client_state).not.toHaveProperty("projection_image_data_url");

    const gateway = await agent
      .post("/api/agi/workstation-tool-gateway/call")
      .send({
        mode: "act",
        agent_runtime: "codex",
        capability_id: "realtime_texture_pack.show_overlay",
        arguments: {},
        turn_id: "turn:rtp-route",
      })
      .expect(200);
    expect(gateway.body).toMatchObject({
      ok: true,
      capability_id: "realtime_texture_pack.show_overlay",
      observation_packet: { status: "client_pending" },
      terminal_eligible: false,
      post_tool_model_step_required: true,
      assistant_answer: false,
    });
    expect(realtimeTexturePackHarnessStore.poll(
      "profile:rtp-route-developer",
      "texture-session:route",
    ).commands).toHaveLength(1);

    await agent.post("/api/agi/realtime-texture-pack/harness/lease")
      .send({ operation: "disable", session_id: "texture-session:route" })
      .expect(200);
    expect(realtimeTexturePackHarnessStore.inspect("profile:rtp-route-developer").lease_active).toBe(false);
  });

  it("round-trips visual-direction commands through the secure UI mailbox", async () => {
    const agent = request.agent(app());
    await agent.post("/api/account/session/sign-in")
      .send({ profile_id: "profile:rtp-route-visual" })
      .expect(200);
    const visualState = {
      control_enabled: true,
      mode: "static_prompt_only",
      preset_id: "playable",
      configuration_revision: 0,
      pinned: false,
      enabled_cue_families: ["biome"],
      selected_targets: ["overlay"],
      source_binding_id: null,
      source_binding_revision: null,
      environment_binding_id: null,
      compatibility_state: "disconnected",
      cue_packet_id: null,
      prompt_revision_id: null,
      visual_treatment_revision_id: null,
      cue_state: "static_fallback",
      fallback_reason: "no_binding",
    };
    await agent.post("/api/agi/realtime-texture-pack/harness/poll")
      .send({
        session_id: "texture-session:route-visual",
        allowed_actions: [],
        visual_direction_control_enabled: true,
        allowed_visual_direction_commands: ["set_custom_visual_directive"],
        client_state: {
          capture_active: true,
          overlay_visible: false,
          session_status: "streaming",
          visual_direction: visualState,
        },
      })
      .expect(200);
    const gateway = await agent.post("/api/agi/workstation-tool-gateway/call")
      .send({
        mode: "act",
        agent_runtime: "codex",
        capability_id: "realtime_texture_pack.set_custom_visual_directive",
        arguments: {
          expected_configuration_revision: 0,
          custom_visual_directive: "bioluminescent moss and stained glass",
        },
        turn_id: "turn:rtp-route-visual",
      })
      .expect(200);
    expect(JSON.stringify(gateway.body)).not.toContain("bioluminescent moss");
    expect(JSON.stringify(gateway.body)).toContain("sha256:");

    const polled = await agent.post("/api/agi/realtime-texture-pack/harness/poll")
      .send({
        session_id: "texture-session:route-visual",
        allowed_actions: [],
        visual_direction_control_enabled: true,
        allowed_visual_direction_commands: ["set_custom_visual_directive"],
        client_state: { capture_active: true, overlay_visible: false, session_status: "streaming", visual_direction: visualState },
      })
      .expect(200);
    expect(polled.body.commands[0].arguments.custom_visual_directive).toContain("bioluminescent moss");
    const commandId = polled.body.commands[0].command_id;

    await agent.post("/api/agi/realtime-texture-pack/harness/ack")
      .send({
        session_id: "texture-session:route-visual",
        command_id: commandId,
        outcome: "completed",
        applied_configuration_revision: 1,
        client_state: {
          capture_active: true,
          overlay_visible: false,
          session_status: "streaming",
          visual_direction: { ...visualState, configuration_revision: 1 },
        },
      })
      .expect(200);
    expect(realtimeTexturePackHarnessStore.inspect("profile:rtp-route-visual").latest_applied_visual_direction_receipt)
      .toMatchObject({ applied_configuration_revision: 1 });
  });
});
