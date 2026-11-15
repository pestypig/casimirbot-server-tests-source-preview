import { DataType, newDb } from "pg-mem";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { runMigrations } from "../migrator";

describe("embedded database migration re-entry", () => {
  it("migrates a fresh pg-mem database and can safely re-enter its migration ledger", async () => {
    const db = newDb({ autoCreateForeignKeyIndices: true });
    db.public.registerFunction({
      name: "length",
      args: [DataType.text],
      returns: DataType.integer,
      implementation: (value: string) => Array.from(value).length,
    });
    const adapter = db.adapters.createPg();
    const pool = new adapter.Pool() as unknown as Pool;
    try {
      await runMigrations(pool);
      const first = await pool.query<{ id: string }>(
        "SELECT id FROM schema_migrations ORDER BY id",
      );
      expect(first.rows.some(({ id }) => id === "048_environment_event_ledger_identity")).toBe(true);
      expect(first.rows.some(({ id }) => id === "192_capped_membership_live_sessions")).toBe(true);
      const liveSessions = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = current_schema()
           AND table_name = 'helix_capped_membership_live_sessions'`,
      );
      expect(liveSessions.rows).toHaveLength(1);

      await runMigrations(pool);
      const second = await pool.query<{ id: string }>(
        "SELECT id FROM schema_migrations ORDER BY id",
      );
      expect(second.rows).toEqual(first.rows);
    } finally {
      await pool.end();
    }
  });
});
