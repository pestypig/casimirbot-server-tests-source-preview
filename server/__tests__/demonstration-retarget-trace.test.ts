import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { trainingTraceSchema } from "../../shared/schema";

let app: express.Express;
let store: typeof import("../services/observability/training-trace-store");
let directory: string;
const demo = () => ({
  demoId: "test-retarget", traceId: "test:retarget", seed: "test-frame-seed",
  frames: [
    { ts: 1000, pose: [0, 0, 0], joints: [0, 0], grip: 0 },
    { ts: 1200, pose: [0.1, 0, 0], joints: [0.1, 0], grip: 0.3 },
    { ts: 2400, pose: [0.2, 0, 0], joints: [0.2, 0], grip: 0.7 },
    { ts: 2600, pose: [0.3, 0, 0], joints: [0.3, 0], grip: 0.1 },
  ],
});

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "casimir-retarget-trace-test-"));
  vi.stubEnv("TRAINING_TRACE_PERSIST", "0");
  vi.stubEnv("TRAINING_TRACE_AUDIT_PATH", path.join(directory, "capture.jsonl"));
  const { demonstrationRouter } = await import("../routes/agi.demonstration");
  const { trainingTraceRouter } = await import("../routes/training-trace");
  store = await import("../services/observability/training-trace-store");
  app = express();
  app.use(express.json());
  app.use("/api/agi/demonstration", demonstrationRouter);
  app.use("/api/agi", trainingTraceRouter);
});
beforeEach(() => store.__resetTrainingTraceStore());
afterAll(() => {
  vi.unstubAllEnvs();
  const resolved = path.resolve(directory);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("casimir-retarget-trace-test-")) {
    throw new Error("Unexpected test cleanup path");
  }
  fs.rmSync(resolved, { recursive: true, force: true });
});

describe("demonstration plan trace provenance", () => {
  it("preserves the real plan and phase events without claiming certified movement", async () => {
    const response = await request(app).post("/api/agi/demonstration/retarget")
      .send({ demo: { ...demo(), traceId: "benchmark:pick-place" } }).expect(200);
    const result = response.body.result;
    expect(result.kinematicValidity.ok).toBe(true);
    const [saved] = store.getTrainingTraceExport();
    expect(saved.payload?.kind).toBe("demonstration_retarget_diagnostic");
    if (saved.payload?.kind !== "demonstration_retarget_diagnostic") throw new Error("Wrong payload kind");
    expect(saved.pass).toBe(false);
    expect(saved.certificate).toBeUndefined();
    expect(saved.source).toEqual({ component: "demonstration-retargeting", proxy: true });
    expect(saved.payload.data).toMatchObject({
      provenanceClass: "demonstration.submitted-frames", certification: "uncertified", certificateRefs: [],
      kinematicValidity: result.kinematicValidity, replaySeed: "test-frame-seed",
      primitivePath: result.primitives.map((item: { id: string }) => item.id),
    });
    expect(saved.payload.data.events.map(event => event.candidateId)).toEqual(saved.payload.data.primitivePath);
    expect(trainingTraceSchema.safeParse(saved).success).toBe(true);
    const exported = await request(app).get("/api/agi/training-trace/export").expect(200);
    const rows = String(exported.text).trim().split("\n").map(line => trainingTraceSchema.parse(JSON.parse(line)));
    expect(rows).toEqual([JSON.parse(JSON.stringify(saved))]);
    const { buildRoboticsHandbackBundle } = await import("../services/robotics-handback");
    expect(buildRoboticsHandbackBundle().replayLinkage).toEqual({ movementEpisodeCount: 0, replaySummaryCount: 0, certificateRefs: [] });
  });

  it("retains failed kinematic checks in the diagnostic result", async () => {
    const response = await request(app).post("/api/agi/demonstration/retarget").send({
      demo: { ...demo(), limits: { maxJointAbs: 0.05, maxStepNorm: 0.05, maxJointDelta: 0.01 } },
    }).expect(200);
    expect(response.body.result.kinematicValidity.ok).toBe(false);
    expect(response.body.result.kinematicValidity.violations.length).toBeGreaterThan(0);
    const [saved] = store.getTrainingTraceExport();
    expect(saved.payload?.data).toHaveProperty("kinematicValidity", response.body.result.kinematicValidity);
    expect(saved.pass).toBe(false);
  });

  it("honors an explicit request not to persist the plan", async () => {
    await request(app).post("/api/agi/demonstration/retarget").send({ demo: demo(), persistTrace: false }).expect(200);
    expect(store.getTrainingTraceExport()).toEqual([]);
  });

  it.each(["pass", "certificate", "proxy", "provenance", "certificateRefs", "sensorCoverage"])(
    "rejects promotion through %s at ingestion and internal storage", async (field) => {
      await request(app).post("/api/agi/demonstration/retarget").send({ demo: demo() }).expect(200);
      const [saved] = store.getTrainingTraceExport();
      const invalid = JSON.parse(JSON.stringify(saved));
      if (field === "pass") invalid.pass = true;
      if (field === "certificate") invalid.certificate = { status: "PASS", certificateHash: "synthetic-test-cert" };
      if (field === "proxy") invalid.source.proxy = false;
      if (field === "provenance") invalid.payload.data.provenanceClass = "robotics.hardware";
      if (field === "certificateRefs") invalid.payload.data.certificateRefs = ["synthetic-test-cert"];
      if (field === "sensorCoverage") invalid.payload.data.sensorChannelCoverage = ["synthetic-sensor"];
      store.__resetTrainingTraceStore();
      await request(app).post("/api/agi/training-trace").send(invalid).expect(400);
      expect(() => store.recordTrainingTrace(invalid)).toThrow();
      expect(trainingTraceSchema.safeParse(invalid).success).toBe(false);
      expect(store.getTrainingTraceExport()).toEqual([]);
    },
  );

  it("round-trips the generated plan through persisted storage", async () => {
    await request(app).post("/api/agi/demonstration/retarget").send({ demo: demo() }).expect(200);
    const [original] = store.getTrainingTraceExport();
    const auditPath = path.join(directory, "persisted.jsonl");
    vi.stubEnv("TRAINING_TRACE_PERSIST", "1");
    vi.stubEnv("TRAINING_TRACE_AUDIT_PATH", auditPath);
    vi.resetModules();
    const writer = await import("../services/observability/training-trace-store");
    const saved = writer.recordTrainingTrace(original);
    await vi.waitFor(() => expect(fs.readFileSync(auditPath, "utf8")).toContain(saved.traceId));
    vi.resetModules();
    const reader = await import("../services/observability/training-trace-store");
    const restored = reader.getTrainingTraceById(saved.id);
    expect(restored?.payload).toEqual(original.payload);
    expect(restored?.pass).toBe(false);
    expect(restored?.certificate).toBeUndefined();
    expect(trainingTraceSchema.safeParse(restored).success).toBe(true);
  });
});
