// Team membership in the dev store: one concern. A row says an agent an entry carries is on the entry's team. Rows are only
// inserted (adding twice is a no-op), so a membership, once stored, applies to every later run of the entry.

import { sqliteTransaction, type SqliteConnection } from "../store/sqlite.js";

export function setupTeamSchema(db: SqliteConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_entry_team (
      entry_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (entry_id, agent_id)
    ) WITHOUT ROWID;
  `);
}

export class StudioTeamStore {
  constructor(private readonly db: SqliteConnection) {}

  /** The agent ids stored as members of `entryId`, in the order they were added. */
  members(entryId: string): string[] {
    return this.db.prepare("SELECT agent_id FROM studio_entry_team WHERE entry_id = ? ORDER BY created_at, agent_id").all(entryId).map((row) => String(row.agent_id));
  }

  /** Stores the membership; false when the agent was a member already. */
  add(entryId: string, agentId: string, at: string): boolean {
    return sqliteTransaction(this.db, () => {
      if (this.db.prepare("SELECT 1 FROM studio_entry_team WHERE entry_id = ? AND agent_id = ?").get(entryId, agentId) !== undefined) return false;
      this.db.prepare("INSERT INTO studio_entry_team (entry_id, agent_id, created_at) VALUES (?, ?, ?)").run(entryId, agentId, at);
      return true;
    });
  }
}
