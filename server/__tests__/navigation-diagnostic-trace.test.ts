import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { movementEpisodePayloadSchema, trainingTraceSchema, type NavigationDiagnosticPayload } from "../../shared/schema";
import { useNavPoseStore } from "../../client/src/store/useNavPoseStore";

type TraceStore = typeof import("../services/observability/training-trace-store");
let store: TraceStore;
let app: express.Express;
let temporaryDirectory: string | undefined;

const diagnosticData = (): NavigationDiagnosticPayload => ({
  episodeId: "test:nav:episode", traceId: "test:nav",
  provenanceClass: "navigation.local-model", certification: "uncertified", certificateRefs: [],
  primitivePath: ["heading:10.00"], metrics: { optimism: 0.5, entropy: 0.5 },
  events: [{ phase: "sense", ts: "2026-11-14T00:00:00.000Z", metadata: { source: "derived" } }],
  replaySeed: "test-only-seed",
});
const diagnosticInput = () => ({
  traceId: "test:nav", pass: false, source: { component: "nav-pose-driver", proxy: true },
  payload: { kind: "navigation_diagnostic" as const, data: diagnosticData() },
});

beforeAll(async () => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "casimir-nav-trace-test-"));
  vi.stubEnv("TRAINING_TRACE_PERSIST", "0");
  vi.stubEnv("TRAINING_TRACE_AUDIT_PATH", path.join(temporaryDirectory, "capture.jsonl"));
  const { trainingTraceRouter } = await import("../routes/training-trace");
  store = await import("../services/observability/training-trace-store");
  app = express();
  app.use(express.json());
  app.use("/api/agi", trainingTraceRouter);
});
beforeEach(() => {
  store.__resetTrainingTraceStore();
  useNavPoseStore.setState({ episodeTraceId: undefined, episodeSeed: undefined, episodeEvents: [] });
});
afterEach(() => { vi.unstubAllGlobals(); });
afterAll(() => {
  vi.unstubAllEnvs();
  if (temporaryDirectory) {
    const resolved = path.resolve(temporaryDirectory);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("casimir-nav-trace-test-")) {
      throw new Error("Unexpected test cleanup path");
    }
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

describe("uncertified local navigation trace capture", () => {
  it("captures actual client phase events through HTTP ingestion, storage and JSONL export", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("/api/agi/training-trace");
      const result = await request(app).post(url).send(JSON.parse(String(init.body)));
      return { ok: result.status === 200 };
    }));
    const nav = useNavPoseStore.getState();
    nav.beginEpisode({ traceId: "test:actual-client-nav", seed: "test-input-summary" });
    nav.recordEpisodePhase({ phase: "sense", metadata: { source: "derived", tick: 1 } });
    nav.recordEpisodePhase({ phase: "premeditate", candidateId: "heading:10.00", predictedDelta: 2 });
    nav.recordEpisodePhase({ phase: "act", controllerRef: "nav-pose-driver", actualDelta: 0.25 });
    nav.recordEpisodePhase({ phase: "compare", predictedDelta: 0, actualDelta: 0.25 });
    const captured = useNavPoseStore.getState().episodeEvents;
    await nav.flushEpisode();
    expect(useNavPoseStore.getState().episodeEvents).toEqual([]);
    const stored = store.getTrainingTraceExport().find(row => row.traceId === "test:actual-client-nav");
    expect(stored?.payload?.kind).toBe("navigation_diagnostic");
    expect(stored?.pass).toBe(false);
    expect(stored?.certificate).toBeUndefined();
    expect(stored?.source?.proxy).toBe(true);
    if (stored?.payload?.kind !== "navigation_diagnostic") throw new Error("Missing diagnostic trace");
    expect(stored.payload.data.events).toEqual(captured);
    expect(stored.payload.data.primitivePath).toEqual(["heading:10.00"]);
    expect(stored.payload.data.replaySeed).toBe("test-input-summary");
    expect(stored.payload.data.certificateRefs).toEqual([]);
    expect(stored.payload.data.certification).toBe("uncertified");
    expect(trainingTraceSchema.safeParse(stored).success).toBe(true);
    const exported = await request(app).get("/api/agi/training-trace/export").expect(200);
    const rows = String(exported.text).trim().split("\n")
      .map(line => trainingTraceSchema.parse(JSON.parse(line)));
    expect(rows.find(row => row.id === stored.id)).toEqual(JSON.parse(JSON.stringify(stored)));
  });

  it.each([
    { pass: true },
    { certificate: { status: "PASS", certificateHash: "synthetic-test-certificate" } },
    { source: { component: "nav-pose-driver", proxy: false } },
  ])("rejects a diagnostic envelope that asserts certification or hides the model source: %j", async (change) => {
    const invalid = { ...diagnosticInput(), ...change };
    await request(app).post("/api/agi/training-trace").send(invalid).expect(400);
    expect(() => store.recordTrainingTrace(invalid)).toThrow();
    expect(store.getTrainingTraceExport()).toEqual([]);
  });

  it.each([
    { certificateRefs: ["synthetic-test-certificate"] },
    { certification: "certified" },
    { provenanceClass: "robotics.hardware" },
    { sensorChannelCoverage: ["synthetic-sensor"] },
  ])("rejects promotion of local model data inside the payload: %j", async (change) => {
    const input = diagnosticInput();
    await request(app).post("/api/agi/training-trace").send({
      ...input, payload: { ...input.payload, data: { ...input.payload.data, ...change } },
    }).expect(400);
    expect(store.getTrainingTraceExport()).toEqual([]);
  });

  it("retains the certificate requirement for robotics movement episodes", async () => {
    const movement = { episodeId: "test:robot", provenanceClass: "robotics.simulation",
      sensorChannelCoverage: ["test:joint.position"], certificateRefs: [],
      metrics: { optimism: 0, entropy: 0 }, events: [] };
    expect(movementEpisodePayloadSchema.safeParse(movement).success).toBe(false);
    await request(app).post("/api/agi/training-trace").send({
      pass: true, payload: { kind: "movement_episode", data: movement },
    }).expect(400);
  });

  it("persists the new record and loads it again without losing its uncertified markers", async () => {
    const auditPath = path.join(temporaryDirectory!, "trace.jsonl");
    vi.stubEnv("TRAINING_TRACE_PERSIST", "1");
    vi.stubEnv("TRAINING_TRACE_AUDIT_PATH", auditPath);
    vi.resetModules();
    const writer = await import("../services/observability/training-trace-store");
    const saved = writer.recordTrainingTrace(diagnosticInput());
    await vi.waitFor(() => {
      const lines = fs.readFileSync(auditPath, "utf8").trim().split("\n");
      expect(lines.some(line => JSON.parse(line).id === saved.id)).toBe(true);
    });
    vi.resetModules();
    const reader = await import("../services/observability/training-trace-store");
    const restored = reader.getTrainingTraceById(saved.id);
    expect(restored?.payload).toEqual(saved.payload);
    expect(restored?.pass).toBe(false);
    expect(restored?.certificate).toBeUndefined();
    expect(trainingTraceSchema.safeParse(restored).success).toBe(true);
  });
});
