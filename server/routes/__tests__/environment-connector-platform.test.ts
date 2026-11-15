import crypto from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDbClient } from "../../db/client";
import {
  environmentConnectorBrowserRouter,
  environmentConnectorPublicRouter,
} from "../environment-connector-platform";
import { accountSessionRouter } from "../account-session";
import { nativeSourcePairingBroker } from
  "../../services/shared-live-room-control/native-source-pairing-broker";
import { reviewedIntegratedWorldId } from
  "../../services/shared-live-room-control/private-source-ingress-grant";

describe("environment connector REST boundary", () => {
  beforeEach(async () => {
    vi.stubEnv(
      "DATABASE_URL",
      `pg-mem://environment-connector-route-${crypto.randomUUID()}`,
    );
    vi.stubEnv("HELIX_LOCAL_PG_MEM_PERSIST", "0");
    await resetDbClient();
  });

  afterEach(async () => {
    await resetDbClient();
    vi.unstubAllEnvs();
  });

  const app = () => {
    const instance = express();
    instance.use(environmentConnectorPublicRouter);
    instance.use("/api/account", express.json(), accountSessionRouter);
    instance.use("/api/agi", environmentConnectorBrowserRouter);
    return instance;
  };

  it("publishes package-only directory records with independent trust axes", async () => {
    const response = await request(app())
      .get("/api/environment-connectors/v1/directory/packages")
      .expect(200);
    expect(response.body).toMatchObject({
      schema: "helix.environment_connector.directory.v1",
      trust_axes: [
        "package_provenance",
        "security_review",
        "runtime_connection_health",
        "observation_quality",
      ],
      private_installation_data_included: false,
      user_evidence_included: false,
    });
    expect(
      response.body.packages.map(
        (entry: { package_id: string }) => entry.package_id,
      ),
    ).toEqual(
      expect.arrayContaining([
        "com.casimirbot.minecraft.paper",
        "com.casimirbot.minecraft.fabric",
        "com.casimirbot.synthetic.fixture",
        "com.casimirbot.system.clock",
      ]),
    );
    expect(JSON.stringify(response.body)).not.toMatch(
      /owner_profile_id|room_id|device_credential|environment_binding_id/,
    );
  });

  it("returns typed bounded parser and device-credential failures", async () => {
    const malformed = await request(app())
      .post("/api/environment-connectors/v1/pairing/start")
      .set("content-type", "application/json")
      .send('{"bad":')
      .expect(400);
    expect(malformed.body).toMatchObject({
      error: "environment_connector_payload_invalid",
      credential_included: false,
    });

    const oversized = await request(app())
      .post("/api/environment-connectors/v1/pairing/start")
      .set("content-type", "application/json")
      .send({
        padding: "x".repeat(70_000),
      })
      .expect(413);
    expect(oversized.body).toMatchObject({
      error: "environment_connector_payload_too_large",
      credential_included: false,
      terminal_eligible: false,
    });

    const unauthorized = await request(app())
      .get("/api/environment-connectors/v1/device/probes/pending")
      .expect(401);
    expect(unauthorized.body).toMatchObject({
      error: "device_credential_invalid",
      credential_included: false,
      raw_content_included: false,
    });

    const malformedBootstrap = await request(app())
      .post("/api/environment-connectors/v1/pairing/redeem")
      .send({ pairing_code: "not-a-code", bearer_token: "must-not-echo" })
      .expect(400);
    expect(malformedBootstrap.body).toMatchObject({
      error: "pairing_request_invalid",
      credential_included: false,
      terminal_eligible: false,
    });
    expect(JSON.stringify(malformedBootstrap.body)).not.toContain(
      "must-not-echo",
    );

    const unauthorizedUnpair = await request(app())
      .post("/api/environment-connectors/v1/pairing/unpair")
      .send({ binding_id: "room_source_binding:test" })
      .expect(401);
    expect(unauthorizedUnpair.body).toMatchObject({
      error: "device_credential_invalid",
      credential_included: false,
      assistant_answer: false,
    });
  });

  it("redeems a staged hosted source only over local Fabric pairing", async () => {
    const ownerProfileId = "profile:native-hosted-route-test";
    const worldDirectory = "C:\\FixtureGames\\Minecraft\\saves\\fixture-world";
    const bindingId = "room_source_binding:11111111-1111-4111-8111-111111111111";
    const bearerToken = `helix_room_src_${"a".repeat(43)}`;
    const staged = nativeSourcePairingBroker.stage({
      hostedAuthority: "https://casimirbot.com",
      localRedeemEndpoint: "http://127.0.0.1:1522/api/environment-connectors/v1/pairing/redeem",
      ownerProfileId, worldDirectory, worldFolder: "fixture-world",
      reviewExpiresAtMs: Date.now() + 300_000,
      claimed: { bindingId,
        roomId: "shared_realtime_room:22222222-2222-4222-8222-222222222222",
        sourceId: "minecraft-source:exact", worldId: reviewedIntegratedWorldId(worldDirectory),
        domainAdapter: "minecraft.fabric_mod.v1",
        endpoint: "https://casimirbot.com/api/room-ingress/v1/bindings/room_source_binding%3A11111111-1111-4111-8111-111111111111",
        bearerToken, expiresAtMs: Date.now() + 600_000 },
    });
    try {
      const wrongWorld = await request(app()).post(
        "/api/environment-connectors/v1/pairing/redeem").send({
        pairing_code: staged.code, redemption_nonce: "n".repeat(43),
        domain_adapter: "minecraft.fabric_mod.v1",
        connector_kind: "minecraft.fabric_mod.v1", connector_version: "0.3.0",
        observed_world_folder: "other save",
      }).expect(409);
      expect(wrongWorld.body).toMatchObject({ error: "hosted_source_pairing_mismatch",
        credential_included: false });
      expect(JSON.stringify(wrongWorld.body)).not.toContain(bearerToken);
      const correct = await request(app()).post(
        "/api/environment-connectors/v1/pairing/redeem").send({
        pairing_code: staged.code, redemption_nonce: "n".repeat(43),
        domain_adapter: "minecraft.fabric_mod.v1",
        connector_kind: "minecraft.fabric_mod.v1", connector_version: "0.3.0",
        observed_world_folder: "fixture-world",
      }).expect(200);
      expect(correct.body).toMatchObject({ ok: true, binding_id: bindingId,
        plugin_config: { bearer_token: bearerToken, execution_enabled: false } });
    } finally { nativeSourcePairingBroker.clearForOwner(ownerProfileId); }
  });

  it("requires exact same-origin browser context before pairing approval", async () => {
    const response = await request(app())
      .post("/api/agi/environment-connectors/pairing/approve")
      .set("content-type", "application/json")
      .send({
        user_code: "ABCD-EFGH",
        room_id: "shared_realtime_room:test",
        room_source_binding_id: "room_source_binding:test",
        approved_capability_ids: ["com.casimirbot.minecraft.inventory.check"],
      })
      .expect(403);
    expect(response.body.error).toBe(
      "environment_connector_browser_cross_origin_forbidden",
    );
  });

  it("preserves typed account admission failures for Device Check", async () => {
    const missingSession = await request(app())
      .get("/api/agi/environment-connectors/devices")
      .expect(401);
    expect(missingSession.body).toMatchObject({
      error: "shared_realtime_room_auth_required",
      credential_included: false,
      answer_authority: false,
      terminal_eligible: false,
    });

    const owner = request.agent(app());
    await owner
      .post("/api/account/session/sign-in")
      .send({
        profile_id: "profile:desktop-public-owner",
        display_name: "Desktop Public Owner",
        account_type: "user",
      })
      .expect(200);
    const lockedUser = await owner
      .get("/api/agi/environment-connectors/devices")
      .expect(403);
    expect(lockedUser.body).toMatchObject({
      error: "shared_realtime_room_locked_by_account_policy",
      credential_included: false,
      answer_authority: false,
      terminal_eligible: false,
    });
  });
});
