import { describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { workspaceOsRouter } from "../../../routes/workspace-os";
import { buildHelixWorkspaceStorageStatus } from "../workspace-storage-status";
import {
  __resetHelixRollingSessionContextStoreForTest,
  buildHelixRollingSessionContextPacket,
} from "../../helix-ask/rolling-session-context";

const buildApp = () => {
  const app = express();
  app.use("/api/workspace-os", workspaceOsRouter);
  return app;
};

describe("Workspace OS storage status", () => {
  it("reports the Ask active context page file as diagnostic storage", async () => {
    __resetHelixRollingSessionContextStoreForTest();
    buildHelixRollingSessionContextPacket({
      threadId: "storage:test",
      currentTurnId: "turn-context",
      sessionId: "storage:test",
      promptText: "Continue the pending geometry task.",
      modelContextWindowTokens: 4096,
    });

    const status = await buildHelixWorkspaceStorageStatus(
      { thread_id: "storage:test", room_id: "room:test" },
      {
        now: () => new Date("2026-06-12T12:00:00.000Z"),
        env: {},
      },
    );
    const contextRecord = status.records.find(
      (record) => record.artifact_id === "helix.ask.active_context_page_file",
    );

    expect(contextRecord).toMatchObject({
      label: "Ask Active Context",
      artifact_type: "active_context_page_file",
      storage_backend: "helix_ask_runtime",
      owner_scope: "thread",
      observed: true,
      approximate: true,
      diagnostics: expect.objectContaining({
        raw_context_included: false,
        raw_history_excluded: true,
        meter_schema: "helix.context_fidelity_meter.v1",
        active_context_total_tokens: expect.any(Number),
        model_context_window_tokens: 4096,
        handoff_state: "idle",
      }),
    });
    expect(contextRecord?.authority).toMatchObject({
      assistant_answer: false,
      raw_content_included: false,
      terminal_eligible: false,
    });
  });

  it("reports read-only storage planes without raw content", async () => {
    const status = await buildHelixWorkspaceStorageStatus(
      { thread_id: "storage:test", room_id: "room:test" },
      {
        now: () => new Date("2026-06-12T12:00:00.000Z"),
        env: {
          WORKSPACE_PROFILE_STORAGE_QUOTA_BYTES: "1048576",
          WORKSPACE_APP_STORAGE_QUOTA_BYTES: "2097152",
          WORKSPACE_BROWSER_LOCAL_STORAGE_SOFT_LIMIT_BYTES: "5242880",
        },
      },
    );
    const serialized = JSON.stringify(status);

    expect(status.schema_version).toBe("helix.workspace_storage_status.v1");
    expect(status.authority).toMatchObject({
      assistant_answer: false,
      raw_content_included: false,
      terminal_eligible: false,
    });
    expect(status.records.every((record) =>
      record.authority.assistant_answer === false &&
      record.authority.raw_content_included === false &&
      record.authority.terminal_eligible === false
    )).toBe(true);
    expect(status.records.find((record) => record.artifact_id === "profile.server")).toMatchObject({
      quota_bytes: 1048576,
      missing_reason: "profile_storage_snapshot_missing",
      diagnostics: expect.objectContaining({
        raw_profile_content_included: false,
      }),
    });
    expect(status.records.find((record) => record.artifact_id === "replit.app_storage")).toMatchObject({
      quota_bytes: 2097152,
      diagnostics: expect.objectContaining({
        raw_object_content_included: false,
      }),
    });
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toMatch(/[A-Za-z]:\\\\|C:\\Users/);
  });

  it("shows temporary solar downloads separately from durable local sources", async () => {
    const status = await buildHelixWorkspaceStorageStatus(
      { profile_id: "profile-solar" },
      { env: { CASIMIR_DESKTOP_HOST: "1" },
        inspectSolarCache: async () => ({ root: "C:\\private\\solar-observations",
          bytes: 70, requestBytes: 20, retainedBytes: 50, otherBytes: 0,
          retainedStoreBytes: { "solar-source-images": 25, "rob-pfss-acquisitions": 25 },
          maxBytes: 512_000_000, freeBytes: 2_000_000_000, busy: false,
          requests: [{id:"request-abc123",bytes:20,modifiedAt:"2026-06-12T12:00:00Z"}],
          scienceRunAllowed: false }),
      },
    );
    expect(status.records.find(record => record.artifact_id === "star_watcher.solar_download_requests"))
      .toMatchObject({ size_bytes: 20, storage_backend: "desktop_local",
        diagnostics: { request_count: 1, automatic_eviction: false } });
    expect(status.records.find(record => record.artifact_id === "star_watcher.solar_retained_sources"))
      .toMatchObject({ size_bytes: 50,
        diagnostics: { exact_replay_mcp: "helix_solar_time_playback_retained_get",
          source_hashes_verified: false } });
    expect(JSON.stringify(status)).not.toContain("C:\\private");
  });

  it("serves sanitized storage route JSON", async () => {
    const response = await request(buildApp())
      .get("/api/workspace-os/storage/status?thread_id=storage%3Atest")
      .expect(200);

    expect(response.body.schema_version).toBe("helix.workspace_storage_status.v1");
    expect(response.body.authority).toMatchObject({
      assistant_answer: false,
      raw_content_included: false,
      terminal_eligible: false,
    });
    expect(Array.isArray(response.body.records)).toBe(true);
  });
});
