import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let app: express.Express;
let localApp: express.Express;
let store: typeof import("../services/observability/training-trace-store");
let directory: string;
const secret = randomBytes(32).toString("hex");
const token = (tenantId?: string) => jwt.sign({ sub: "test-owner", tenantId }, secret);
const demo = {
  demoId: "tenant-test", traceId: "benchmark:pick-place", seed: "tenant-test-seed",
  frames: [
    { ts: 1000, pose: [0, 0, 0], joints: [0, 0], grip: 0 },
    { ts: 1200, pose: [0.1, 0, 0], joints: [0.1, 0], grip: 0.3 },
  ],
};
const endpoints = ["retarget", "benchmark/pick-place", "handback/summary"] as const;
const call = (endpoint: typeof endpoints[number]) => endpoint === "handback/summary"
  ? request(app).get("/api/agi/demonstration/" + endpoint)
  : request(app).post("/api/agi/demonstration/" + endpoint).send({ demo });

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "casimir-demo-tenant-test-"));
  vi.stubEnv("JWT_SECRET", secret);
  vi.stubEnv("ENABLE_AGI_AUTH", "1");
  vi.stubEnv("AGI_TENANT_REQUIRED", "1");
  vi.stubEnv("TRAINING_TRACE_PERSIST", "0");
  vi.stubEnv("TRAINING_TRACE_AUDIT_PATH", path.join(directory, "capture.jsonl"));
  vi.resetModules();
  const { requireJwtMiddleware } = await import("../auth/jwt");
  const { demonstrationRouter } = await import("../routes/agi.demonstration");
  const { trainingTraceRouter } = await import("../routes/training-trace");
  store = await import("../services/observability/training-trace-store");
  app = express();
  app.use(express.json());
  // Same middleware order as the authenticated /api/agi mount in routes.ts.
  app.use("/api/agi", requireJwtMiddleware);
  app.use("/api/agi/demonstration", demonstrationRouter);
  app.use("/api/agi", trainingTraceRouter);
  localApp = express();
  localApp.use(express.json());
  localApp.use("/api/agi/demonstration", demonstrationRouter);
});
beforeEach(() => {
  store.__resetTrainingTraceStore();
  vi.stubEnv("AGI_TENANT_REQUIRED", "1");
});
afterAll(() => {
  vi.unstubAllEnvs();
  const resolved = path.resolve(directory);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
      !path.basename(resolved).startsWith("casimir-demo-tenant-test-")) {
    throw new Error("Unexpected test cleanup path");
  }
  fs.rmSync(resolved, { recursive: true, force: true });
});

describe("demonstration tenant scope", () => {
  it.each(endpoints)("rejects unauthenticated %s without recording evidence", async endpoint => {
    await call(endpoint).expect(401);
    expect(store.getTrainingTraceExport()).toEqual([]);
  });

  it.each(endpoints)("rejects a missing required tenant on %s", async endpoint => {
    const response = await call(endpoint).set("Authorization", "Bearer " + token()).expect(401);
    expect(response.body.error).toBe("tenant-required");
    expect(store.getTrainingTraceExport()).toEqual([]);
  });

  it.each(endpoints)("rejects a conflicting tenant header on %s", async endpoint => {
    const response = await call(endpoint).set("Authorization", "Bearer " + token("tenant-a"))
      .set("X-Tenant-Id", "tenant-b").expect(403);
    expect(response.body.error).toBe("tenant-mismatch");
    expect(store.getTrainingTraceExport()).toEqual([]);
  });

  it("keeps two tenants' captures and summaries disjoint even with identical trace IDs", async () => {
    store.recordTrainingTrace({
      traceId: demo.traceId, pass: false,
      certificate: { status: "FAIL", certificateHash: null, certificateId: "legacy-unscoped-test" },
    });
    for (const tenantId of ["tenant-a", "tenant-b"]) {
      const auth = "Bearer " + token(tenantId);
      await request(app).post("/api/agi/demonstration/retarget").set("Authorization", auth)
        .query({ tenantId: "spoof-query" })
        .send({ demo, tenantId: "spoof-body" }).expect(200);
      await request(app).post("/api/agi/demonstration/benchmark/pick-place")
        .set("Authorization", auth).send({ tenantId: "spoof-body" }).expect(200);
      store.recordTrainingTrace({
        tenantId, traceId: demo.traceId, pass: false,
        certificate: { status: "FAIL", certificateHash: null, certificateId: tenantId + "-test-certificate" },
      });
    }
    for (const tenantId of ["tenant-a", "tenant-b"]) {
      const expected = store.getTrainingTraceExport({ tenantId });
      expect(expected).toHaveLength(3);
      expect(expected.every(trace => trace.tenantId === tenantId)).toBe(true);
      expect(expected.some(trace => trace.payload?.kind === "demonstration_retarget_diagnostic")).toBe(true);
      const auth = "Bearer " + token(tenantId);
      const exported = await request(app).get("/api/agi/training-trace/export")
        .set("Authorization", auth).expect(200);
      const rows = exported.text.trim().split("\n").map((line: string) => JSON.parse(line));
      expect(rows.map((row: { id: string }) => row.id).sort()).toEqual(expected.map(row => row.id).sort());
      const response = await request(app).get("/api/agi/demonstration/handback/summary")
        .query({ tenantId: "spoof-query" }).set("Authorization", auth).expect(200);
      expect(response.body.bundle.benchmarkTraceCount).toBe(3);
      expect(response.body.bundle.benchmarkTraceIds.sort()).toEqual(expected.map(row => row.id).sort());
      expect(response.body.bundle.replayLinkage).toEqual({
        movementEpisodeCount: 0, replaySummaryCount: 0,
        certificateRefs: [tenantId + "-test-certificate"],
      });
    }
  });

  it("retains explicit no-persist behavior without bypassing required scope", async () => {
    await request(app).post("/api/agi/demonstration/retarget")
      .set("Authorization", "Bearer " + token("tenant-a"))
      .send({ demo, persistTrace: false }).expect(200);
    await request(app).post("/api/agi/demonstration/retarget")
      .set("Authorization", "Bearer " + token())
      .send({ demo, persistTrace: false }).expect(401);
    expect(store.getTrainingTraceExport()).toEqual([]);
  });

  it("preserves the configured header fallback, without treating it as verified membership", async () => {
    await call("benchmark/pick-place").set("Authorization", "Bearer " + token())
      .set("X-Customer-Id", "tenant-header").expect(200);
    expect(store.getTrainingTraceExport().map(trace => trace.tenantId)).toEqual(["tenant-header"]);
  });

  it("preserves local unscoped mode only when tenant requirements are disabled", async () => {
    vi.stubEnv("AGI_TENANT_REQUIRED", "0");
    await request(localApp).post("/api/agi/demonstration/retarget").send({ demo }).expect(200);
    const [trace] = store.getTrainingTraceExport();
    expect(trace.tenantId).toBeUndefined();
    const response = await request(localApp).get("/api/agi/demonstration/handback/summary").expect(200);
    expect(response.body.bundle.benchmarkTraceIds).toEqual([trace.id]);
  });

  it("preserves tenant ownership across a persisted-store reload", async () => {
    for (const tenantId of ["tenant-a", "tenant-b"]) {
      await call("retarget").set("Authorization", "Bearer " + token(tenantId)).expect(200);
    }
    const originals = store.getTrainingTraceExport();
    const auditPath = path.join(directory, "persisted.jsonl");
    vi.stubEnv("TRAINING_TRACE_PERSIST", "1");
    vi.stubEnv("TRAINING_TRACE_AUDIT_PATH", auditPath);
    vi.resetModules();
    const writer = await import("../services/observability/training-trace-store");
    const saved = originals.map(trace => writer.recordTrainingTrace(trace));
    await vi.waitFor(() => {
      const lines = fs.readFileSync(auditPath, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
    });
    vi.resetModules();
    const reader = await import("../services/observability/training-trace-store");
    for (const tenantId of ["tenant-a", "tenant-b"]) {
      const restored = reader.getTrainingTraceExport({ tenantId });
      expect(restored).toHaveLength(1);
      expect(restored[0].id).toBe(saved.find(trace => trace.tenantId === tenantId)?.id);
      expect(restored[0].tenantId).toBe(tenantId);
      expect(restored[0].payload?.kind).toBe("demonstration_retarget_diagnostic");
    }
  });
});
