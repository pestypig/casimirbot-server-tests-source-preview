import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureDatabase, getPool, resetDbClient } from "../../../../db/client";
import { withSharedRealtimeRoomTransaction } from
  "../../../helix-ask/realtime-room/room-store/database";
import { createSharedRealtimeRoomSourceBindingWithoutCredential,
  persistSharedRealtimeRoomSourceCredentialForTrustedClaim } from
  "../../../helix-ask/realtime-room/source-link-store";
import {
  ConnectorBootstrapPairingError,
  createConnectorBootstrapPairing,
  createOrRecoverReadOnlyFabricSourcePairing,
  redeemConnectorBootstrapPairing,
  unpairConnectorBootstrapBinding,
} from "../bootstrap-service";
import { configurePrivateSourceIngressGrantReader,
  readPrivateSourceIngressGrantByOwner, reviewedIntegratedWorldId } from
  "../../../shared-live-room-control/private-source-ingress-grant";

const PROFILE_ID = "profile:bootstrap-pairing-owner";
const ROOM_ID = "shared_realtime_room:bootstrap-pairing";
const REVIEWED_WORLD_DIRECTORY =
  "C:\\FixtureGames\\Minecraft\\saves\\Fixture_World - Example Test Save";

const sourcePluginConfig = (
  config: Awaited<ReturnType<typeof redeemConnectorBootstrapPairing>>["pluginConfig"],
) => {
  if (!("bearer_token" in config)) {
    throw new Error("Expected a source pairing configuration.");
  }
  return config;
};

const seed = async (): Promise<void> => {
  await ensureDatabase();
  const db = getPool();
  await db.query(
    `
      INSERT INTO helix_accounts (
        profile_id, display_name, account_type, provider
      ) VALUES ($1, 'Pairing owner', 'developer', 'local');
    `,
    [PROFILE_ID],
  );
  await db.query(
    `
      INSERT INTO helix_shared_realtime_rooms (
        room_id, owner_profile_id, title, status
      ) VALUES ($1, $2, 'Pairing room', 'active');
    `,
    [ROOM_ID, PROFILE_ID],
  );
};

describe("connector bootstrap pairing", () => {
  it("does not alias same-named saves in separate game directories", () => {
    expect(reviewedIntegratedWorldId(
      "C:\\FixtureGames\\Minecraft\\saves\\fixture-world",
    )).toBe(
      "minecraft:integrated-path-sha256:548e1d58ed1bbc440f8f43f5b2b6fc20aabf5eb924baea8620434070dc590b81",
    );
    expect(reviewedIntegratedWorldId(REVIEWED_WORLD_DIRECTORY)).toBe(
      reviewedIntegratedWorldId(REVIEWED_WORLD_DIRECTORY.toLowerCase()
        .replace(/\\/gu, "/") + "/"));
    expect(reviewedIntegratedWorldId(REVIEWED_WORLD_DIRECTORY)).toBe(
      "minecraft:integrated-path-sha256:d0b1599b4ec7de8ca53b595e44c917fd568df97842ee2a9d18f78068fcd84bbb");
    expect(reviewedIntegratedWorldId(REVIEWED_WORLD_DIRECTORY)).not.toBe(
      reviewedIntegratedWorldId(
        "C:\\isolated\\.minecraft\\saves\\Fixture_World - Example Test Save"));
  });

  it("rejects a native grant whose save path does not match its reviewed folder", async () => {
    configurePrivateSourceIngressGrantReader(async () => ({
      expiresAtMs: Date.now() + 60_000,
      worldFolder: "fixture-world",
      worldDirectory: "C:\\Minecraft\\saves\\different-save",
    }));
    await expect(readPrivateSourceIngressGrantByOwner({
      profileRef: PROFILE_ID, mcpClientRef: null, roomRef: ROOM_ID,
      adapter: "minecraft.fabric_mod.v1",
    })).resolves.toBeNull();
  });

  beforeEach(async () => {
    vi.stubEnv(
      "DATABASE_URL",
      `pg-mem://connector-bootstrap-pairing-${crypto.randomUUID()}`,
    );
    vi.stubEnv("HELIX_LOCAL_PG_MEM_PERSIST", "0");
    vi.stubEnv("CASIMIR_PUBLIC_BASE_URL", "http://localhost:5050");
    await resetDbClient();
    await seed();
  });

  afterEach(async () => {
    configurePrivateSourceIngressGrantReader(null);
    await resetDbClient();
    vi.unstubAllEnvs();
  });

  it("refuses a reviewed Fabric pairing code after its source review ends", async () => {
    let reviewCurrent = true;
    configurePrivateSourceIngressGrantReader(async input =>
      reviewCurrent && input.profileRef === PROFILE_ID &&
      input.roomRef === ROOM_ID && input.mcpClientRef === null
        ? { expiresAtMs: Date.now() + 3_600_000,
          worldFolder: "Fixture_World - Example Test Save",
          worldDirectory: REVIEWED_WORLD_DIRECTORY } : null);
    const created = await createConnectorBootstrapPairing({
      roomId: ROOM_ID,
      ownerProfileId: PROFILE_ID,
      purpose: "create",
      worldId: "minecraft:caller-supplied-world",
      domainAdapter: "minecraft.fabric_mod.v1",
      sourceLabel: "Reviewed Fabric sensor",
      credentialTtlMs: 3_600_000,
      requiresCurrentSourceReview: true,
      idempotencyKey: "reviewed-fabric-pairing-code",
    });
    expect(created.pairing.world_id).toBe(reviewedIntegratedWorldId(
      REVIEWED_WORLD_DIRECTORY));
    expect(created.pairing.world_id).toMatch(/^minecraft:integrated-path-sha256:/u);
    const bindingIdentity = await getPool().query<{ source_id: string }>(
      `SELECT source_id FROM helix_room_source_bindings WHERE binding_id = $1`,
      [created.pairing.binding_id]);
    await expect(withSharedRealtimeRoomTransaction(db =>
      persistSharedRealtimeRoomSourceCredentialForTrustedClaim({
        bindingId: created.pairing.binding_id, roomId: ROOM_ID,
        sourceId: bindingIdentity.rows[0]!.source_id,
        ownerProfileId: PROFILE_ID, purpose: "create",
        credentialTtlMs: 60_000,
        expectedWorldId: reviewedIntegratedWorldId(
          "C:\\isolated\\.minecraft\\saves\\Fixture_World - Example Test Save"),
      }, db))).rejects.toMatchObject({ code: "room_source_identity_mismatch" });
    const nonce = crypto.randomBytes(32).toString("base64url");
    const redeem = () => redeemConnectorBootstrapPairing({
      pairingCode: created.pairingCode,
      redemptionNonce: nonce,
      domainAdapter: "minecraft.fabric_mod.v1",
      connectorKind: "minecraft.fabric_mod.v1",
      connectorVersion: "0.1.0",
      observedWorldFolder: "Fixture_World - Example Test Save",
      pairingEndpoint: "http://localhost:1522/api/environment-connectors/v1/pairing/redeem",
    });
    reviewCurrent = false;
    await expect(redeem()).rejects.toMatchObject({
      code: "connector_pairing_forbidden", statusCode: 403,
    });
    const before = await getPool().query<{ status: string }>(
      `SELECT status FROM helix_connector_pairing_codes WHERE pairing_id = $1`,
      [created.pairing.pairing_id]);
    expect(before.rows[0]?.status).toBe("pending");
    const credentials = await getPool().query<{ credential_id: string }>(
      `SELECT credential_id FROM helix_room_source_credentials WHERE binding_id = $1`,
      [created.pairing.binding_id]);
    expect(credentials.rows).toHaveLength(0);

    reviewCurrent = true;
    await expect(redeemConnectorBootstrapPairing({
      pairingCode: created.pairingCode, redemptionNonce: nonce,
      domainAdapter: "minecraft.fabric_mod.v1",
      connectorKind: "minecraft.fabric_mod.v1", connectorVersion: "0.1.0",
      observedWorldFolder: "another-world",
      pairingEndpoint: "http://localhost:1522/api/environment-connectors/v1/pairing/redeem",
    })).rejects.toMatchObject({ code: "connector_pairing_identity_mismatch" });
    const accepted = await redeem();
    expect(accepted.replayed).toBe(false);
    reviewCurrent = false;
    await expect(redeem()).rejects.toMatchObject({
      code: "connector_pairing_forbidden", statusCode: 403,
    });
  });

  it("replaces a revoked Fabric sensing binding in the same room and world without action credentials", async () => {
    const original = await createConnectorBootstrapPairing({
      roomId: ROOM_ID,
      ownerProfileId: PROFILE_ID,
      purpose: "create",
      worldId: "minecraft:peaceful-recovery-test",
      domainAdapter: "minecraft.fabric_mod.v1",
      sourceLabel: "Saved Fabric server",
      idempotencyKey: "pairing-recovery-original",
    });
    const redeemed = await redeemConnectorBootstrapPairing({
      pairingCode: original.pairingCode,
      redemptionNonce: crypto.randomBytes(32).toString("base64url"),
      domainAdapter: "minecraft.fabric_mod.v1",
      connectorKind: "minecraft.fabric_mod.v1",
      connectorVersion: "0.1.0",
      pairingEndpoint: "http://localhost:1522/api/environment-connectors/v1/pairing/redeem",
    });
    await unpairConnectorBootstrapBinding({
      bindingId: redeemed.binding.binding_id,
      bearerToken: sourcePluginConfig(redeemed.pluginConfig).bearer_token,
    });
    const recovered = await createOrRecoverReadOnlyFabricSourcePairing({
      roomId: ROOM_ID,
      ownerProfileId: PROFILE_ID,
      bindingId: redeemed.binding.binding_id,
      credentialTtlMs: 3_600_000,
      idempotencyKey: "pairing-recovery-replacement",
    });
    expect(recovered.pairing.binding_id).not.toBe(redeemed.binding.binding_id);
    expect(recovered.pairing).toMatchObject({
      purpose: "create",
      domain_adapter: "minecraft.fabric_mod.v1",
      command_credential_requested: false,
      action_credential_requested: false,
    });
    const replay = await createOrRecoverReadOnlyFabricSourcePairing({
      roomId: ROOM_ID,
      ownerProfileId: PROFILE_ID,
      bindingId: redeemed.binding.binding_id,
      credentialTtlMs: 3_600_000,
      idempotencyKey: "pairing-recovery-replacement",
    });
    expect(replay.pairing.binding_id).toBe(recovered.pairing.binding_id);
    const replacement = await redeemConnectorBootstrapPairing({
      pairingCode: recovered.pairingCode,
      redemptionNonce: crypto.randomBytes(32).toString("base64url"),
      domainAdapter: "minecraft.fabric_mod.v1",
      connectorKind: "minecraft.fabric_mod.v1",
      connectorVersion: "0.1.0",
      pairingEndpoint: "http://localhost:1522/api/environment-connectors/v1/pairing/redeem",
    });
    expect(replacement.binding).toMatchObject({
      room_id: ROOM_ID,
      world_id: "minecraft:peaceful-recovery-test",
      domain_adapter: "minecraft.fabric_mod.v1",
      status: "active",
    });
  });

  it("replaces an unclaimed Fabric source with a private local pairing", async () => {
    const unclaimed = await createSharedRealtimeRoomSourceBindingWithoutCredential({
      roomId: ROOM_ID, ownerProfileId: PROFILE_ID,
      worldId: "minecraft:pending-local-shelter-source",
      domainAdapter: "minecraft.fabric_mod.v1",
      sourceLabel: "Pending local shelter sensor",
    });
    expect(unclaimed.status).toBe("pending_credential_claim");

    const created = await createOrRecoverReadOnlyFabricSourcePairing({
      roomId: ROOM_ID, ownerProfileId: PROFILE_ID,
      bindingId: unclaimed.binding_id, credentialTtlMs: 3_600_000,
      idempotencyKey: "pending-local-shelter-handoff",
    });
    expect(created.pairing).toMatchObject({
      purpose: "create", domain_adapter: "minecraft.fabric_mod.v1",
      world_id: unclaimed.world_id,
      command_credential_requested: false, action_credential_requested: false,
    });
    expect(created.pairing.binding_id).not.toBe(unclaimed.binding_id);
    const replacement = await redeemConnectorBootstrapPairing({
      pairingCode: created.pairingCode,
      redemptionNonce: crypto.randomBytes(32).toString("base64url"),
      domainAdapter: "minecraft.fabric_mod.v1",
      connectorKind: "minecraft.fabric_mod.v1",
      connectorVersion: "0.4.17",
      pairingEndpoint: "http://localhost:1522/api/environment-connectors/v1/pairing/redeem",
    });
    expect(replacement.binding).toMatchObject({
      room_id: ROOM_ID, world_id: unclaimed.world_id, status: "active",
    });
    const original = await getPool().query<{ credential_id: string }>(
      `SELECT credential_id FROM helix_room_source_credentials WHERE binding_id = $1`,
      [unclaimed.binding_id]);
    expect(original.rows).toHaveLength(0);
  });

  it("creates, idempotently redeems, rotates, and self-revokes a canonical source binding", async () => {
    const created = await createConnectorBootstrapPairing({
      roomId: ROOM_ID,
      ownerProfileId: PROFILE_ID,
      purpose: "create",
      domainAdapter: "minecraft.fabric_mod.v1",
      sourceLabel: "Fabric test source",
      idempotencyKey: "pairing-create-idempotency-one",
    });
    expect(created.pairing).toMatchObject({
      schema: "helix.connector_pairing.v1",
      status: "pending",
      domain_adapter: "minecraft.fabric_mod.v1",
      code_included: false,
      credential_included: false,
      assistant_answer: false,
    });
    expect(created.pairingCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);

    const replayedCreate = await createConnectorBootstrapPairing({
      roomId: ROOM_ID,
      ownerProfileId: PROFILE_ID,
      purpose: "create",
      domainAdapter: "minecraft.fabric_mod.v1",
      sourceLabel: "Fabric test source",
      idempotencyKey: "pairing-create-idempotency-one",
    });
    expect(replayedCreate.pairing.pairing_id).toBe(created.pairing.pairing_id);
    expect(replayedCreate.pairingCode).toBe(created.pairingCode);

    const nonce = crypto.randomBytes(32).toString("base64url");
    const redeemed = await redeemConnectorBootstrapPairing({
      pairingCode: created.pairingCode,
      redemptionNonce: nonce,
      domainAdapter: "minecraft.fabric_mod.v1",
      connectorKind: "minecraft.fabric_mod.v1",
      connectorVersion: "0.1.0",
      pairingEndpoint:
        "http://localhost:1522/api/environment-connectors/v1/pairing/redeem",
    });
    expect(redeemed).toMatchObject({
      pairingId: created.pairing.pairing_id,
      replayed: false,
      pluginConfig: {
        domain_adapter: "minecraft.fabric_mod.v1",
        execution_enabled: false,
      },
    });
    expect(redeemed.binding.public_ingress_base_url).toContain(
      "http://localhost:5050",
    );
    const redeemedConfig = sourcePluginConfig(redeemed.pluginConfig);
    expect(redeemedConfig.endpoint).toBe(
      `http://localhost:1522/api/room-ingress/v1/bindings/${encodeURIComponent(
        redeemed.binding.binding_id,
      )}`,
    );
    expect(redeemedConfig.bearer_token).toMatch(/^helix_room_src_/);

    const idempotentReplay = await redeemConnectorBootstrapPairing({
      pairingCode: created.pairingCode,
      redemptionNonce: nonce,
      domainAdapter: "minecraft.fabric_mod.v1",
      connectorKind: "minecraft.fabric_mod.v1",
      connectorVersion: "0.1.0",
      pairingEndpoint:
        "http://localhost:1522/api/environment-connectors/v1/pairing/redeem",
    });
    expect(idempotentReplay.replayed).toBe(true);
    const replayedConfig = sourcePluginConfig(idempotentReplay.pluginConfig);
    expect(replayedConfig.bearer_token).toBe(
      redeemedConfig.bearer_token,
    );

    await expect(
      redeemConnectorBootstrapPairing({
        pairingCode: created.pairingCode,
        redemptionNonce: crypto.randomBytes(32).toString("base64url"),
        domainAdapter: "minecraft.fabric_mod.v1",
        connectorKind: "minecraft.fabric_mod.v1",
        connectorVersion: "0.1.0",
        pairingEndpoint:
          "https://helix.example.test/api/environment-connectors/v1/pairing/redeem",
      }),
    ).rejects.toBeInstanceOf(ConnectorBootstrapPairingError);

    const rotated = await createConnectorBootstrapPairing({
      roomId: ROOM_ID,
      ownerProfileId: PROFILE_ID,
      purpose: "rotate",
      bindingId: redeemed.binding.binding_id,
      domainAdapter: "minecraft.fabric_mod.v1",
      idempotencyKey: "pairing-rotate-idempotency-one",
    });
    const rotatedRedemption = await redeemConnectorBootstrapPairing({
      pairingCode: rotated.pairingCode,
      redemptionNonce: crypto.randomBytes(32).toString("base64url"),
      domainAdapter: "minecraft.fabric_mod.v1",
      connectorKind: "minecraft.fabric_mod.v1",
      connectorVersion: "0.1.0",
      pairingEndpoint:
        "https://helix.example.test/api/environment-connectors/v1/pairing/redeem",
    });
    expect(rotatedRedemption.binding.binding_id).toBe(
      redeemed.binding.binding_id,
    );
    const rotatedConfig = sourcePluginConfig(rotatedRedemption.pluginConfig);
    expect(rotatedConfig.bearer_token).not.toBe(
      redeemedConfig.bearer_token,
    );

    await expect(
      unpairConnectorBootstrapBinding({
        bindingId: redeemed.binding.binding_id,
        bearerToken: redeemedConfig.bearer_token,
      }),
    ).rejects.toMatchObject({ code: "room_source_credential_expired" });
    const revoked = await unpairConnectorBootstrapBinding({
      bindingId: redeemed.binding.binding_id,
      bearerToken: rotatedConfig.bearer_token,
    });
    expect(revoked.status).toBe("revoked");

    const dbText = JSON.stringify(
      (
        await getPool().query(
          "SELECT * FROM helix_connector_pairing_codes ORDER BY created_at;",
        )
      ).rows,
    );
    expect(dbText).not.toContain(created.pairingCode);
    expect(dbText).not.toContain(redeemedConfig.bearer_token);
    expect(dbText).not.toContain(rotatedConfig.bearer_token);
  });

  it("revokes an expired unredeemed create binding before issuing its replacement", async () => {
    const stale = await createConnectorBootstrapPairing({
      roomId: ROOM_ID,
      ownerProfileId: PROFILE_ID,
      purpose: "create",
      domainAdapter: "minecraft.fabric_mod.v1",
      sourceLabel: "Expired Fabric source",
      idempotencyKey: "pairing-expired-create-one",
    });
    const db = getPool();
    await db.query(
      `
        UPDATE helix_connector_pairing_codes
        SET expires_at = '2000-01-01T00:00:00.000Z'
        WHERE pairing_id = $1;
      `,
      [stale.pairing.pairing_id],
    );

    const replacement = await createConnectorBootstrapPairing({
      roomId: ROOM_ID,
      ownerProfileId: PROFILE_ID,
      purpose: "create",
      domainAdapter: "minecraft.fabric_mod.v1",
      sourceLabel: "Replacement Fabric source",
      idempotencyKey: "pairing-expired-create-two",
    });

    expect(replacement.pairing.status).toBe("pending");
    expect(
      (
        await db.query<{ status: string }>(
          `SELECT status FROM helix_room_source_bindings WHERE binding_id = $1;`,
          [stale.pairing.binding_id],
        )
      ).rows[0]?.status,
    ).toBe("revoked");
  });
});
