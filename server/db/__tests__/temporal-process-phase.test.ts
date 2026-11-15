import { expect, it, vi } from "vitest";
import path from "node:path";
import { tmpdir } from "node:os";
import { closeTemporalEpochGapSql } from "../../services/environment-connectors/actions/temporal-epoch-gap";
import { helixEnvironmentTimeSha256 } from "@shared/helix-environment-time";

vi.mock("../migrator", () => ({ runMigrations: async (pool: any) => {
  await pool.query(`CREATE TABLE helix_environment_action_connector_manifests (
    manifest_id text primary key, action_authority_id text, producer_epoch_ref text);
    CREATE TABLE helix_environment_action_requests (
    action_request_id text primary key, action_authority_id text, connector_manifest_id text,
    request_payload jsonb, status text, cancellation_reason text, completed_at timestamptz, updated_at timestamptz);
    CREATE TABLE helix_environment_durable_goals (goal_id text primary key);`);
  const [m082, m083, m085, m086, m133] = await Promise.all([
    import("../migrations/082_environment_temporal_frontiers"),
    import("../migrations/083_environment_temporal_plan_admissions"),
    import("../migrations/085_environment_temporal_checkpoint_association"),
    import("../migrations/086_environment_temporal_resident_action"),
    import("../migrations/133_responses_decision_source_snapshot"),
  ]);
  for (const migration of [m082.migration082, m083.migration083, m085.migration085,
    m086.migration086, m133.migration133]) {
    await migration.run(pool, { enablePgvector: false });
  }
} }));
vi.mock("../../services/runtime/runtime-memory-governor", () => ({ scheduleRuntimeIdleMemorySettle: () => undefined }));

const directory = process.env.ET6_PERSIST_PROCESS_DIR;
it.skipIf(!directory)("runs one isolated persistence process phase", async () => {
  const resolved = path.resolve(directory!);
  expect(path.dirname(resolved)).toBe(path.resolve(tmpdir()));
  expect(path.basename(resolved).startsWith("casimir-et6-process-")).toBe(true);
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("HELIX_LOCAL_DB_PATH", path.join(resolved, "snapshot.json"));
  vi.stubEnv("HELIX_LOCAL_PG_MEM_PERSIST", "1");
  vi.stubEnv("HELIX_LOCAL_PG_MEM_WRITE_MODE", "deferred");
  const db = await import("../client");
  await db.ensureDatabase();
  const phase = process.env.ET6_PERSIST_PROCESS_PHASE;
  if (phase === "write") {
    await db.getPool().query("INSERT INTO helix_environment_durable_goals VALUES ('goal:resident')");
    await db.getPool().query("INSERT INTO helix_environment_action_connector_manifests VALUES ('old','authority','old-epoch')");
    await db.getPool().query(`INSERT INTO helix_environment_action_requests
      (action_request_id,action_authority_id,connector_manifest_id,request_payload,status)
      VALUES ('resident','authority','old','{"temporal_plan":{"plan_id":"fixture"}}','running')`);
    await db.getPool().query(`INSERT INTO helix_environment_temporal_frontiers
      (frontier_id,goal_id,goal_revision,frontier_revision,observation_evidence_ref,
      observation_producer_epoch_ref,action_producer_epoch_ref,identity_hash,payload_hash,
      frontier_payload,observed_at,retained_until)
      VALUES ('frontier:resident','goal:resident',1,1,'event:collision','epoch:observation',
      'old-epoch','identity:resident',$1,$2,'2026-01-01T00:00:00Z','2030-01-01T00:00:00Z')`,
    [helixEnvironmentTimeSha256({ checkpoint_event_id: "event:collision" }),
      JSON.stringify({ checkpoint_event_id: "event:collision" })]);
    const decision = { decision_id: "decision:resident", choice_id: "choice:detour",
      checkpoint_event_id: "event:collision" };
    await db.getPool().query(`INSERT INTO helix_environment_temporal_plan_admissions
      (plan_id,plan_hash,source_plan,compilation_hash,compilation_artifact,
      action_request_id,frontier_id,goal_id,goal_revision,reasoning_binding_id,
      reasoning_binding_epoch,client_continuation_ref,responses_decision_snapshot,
      responses_decision_snapshot_hash)
      VALUES ('plan:resident',$1,$2,$3,$4,'resident','frontier:resident',
      'goal:resident',1,'binding:resident',1,'task:resident',$5,$6)`, [
      helixEnvironmentTimeSha256({ plan_id: "plan:resident" }),
      JSON.stringify({ plan_id: "plan:resident" }),
      helixEnvironmentTimeSha256({ compilation: "fixture" }),
      JSON.stringify({ compilation: "fixture" }),
      JSON.stringify(decision), helixEnvironmentTimeSha256(decision),
    ]);
  } else if (phase === "replace") {
    expect((await db.getPool().query("SELECT status FROM helix_environment_action_requests")).rows[0].status).toBe("running");
    expect((await db.getPool().query(`SELECT responses_decision_snapshot FROM
      helix_environment_temporal_plan_admissions`)).rows[0].responses_decision_snapshot)
      .toMatchObject({ choice_id: "choice:detour" });
    await db.getPool().query(closeTemporalEpochGapSql, ["authority", "replacement-epoch"]);
  } else {
    expect(phase).toBe("verify");
    expect((await db.getPool().query("SELECT status,cancellation_reason FROM helix_environment_action_requests")).rows[0])
      .toEqual({ status: "connector_offline", cancellation_reason: "producer_epoch_replaced_evidence_incomplete_no_replay" });
    expect((await db.getPool().query(`SELECT responses_decision_snapshot,
      responses_decision_snapshot_hash FROM helix_environment_temporal_plan_admissions`)).rows[0])
      .toEqual({ responses_decision_snapshot: { decision_id: "decision:resident",
        choice_id: "choice:detour", checkpoint_event_id: "event:collision" },
      responses_decision_snapshot_hash: helixEnvironmentTimeSha256({
        decision_id: "decision:resident", choice_id: "choice:detour",
        checkpoint_event_id: "event:collision" }) });
  }
  // This fixture uses the production temporal migrations, but deliberately
  // stubs their unrelated parent tables rather than the full application schema.
  await db.requireLocalDatabaseSnapshotIfEnabled([
    "helix_environment_action_connector_manifests", "helix_environment_action_requests",
    "helix_environment_durable_goals", "helix_environment_temporal_frontiers",
    "helix_environment_temporal_plan_admissions",
  ]);
  // No reset/reopen inside this process. The parent launches the next process.
}, 30000);
