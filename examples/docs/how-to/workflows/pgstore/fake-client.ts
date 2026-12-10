// A stand-in for a PostgreSQL client, for the keyless example and its test. It answers the
// statements `PostgresWorkflowStore` sends from a map and records them, so no server is needed.
// Each parameter is read by the $n the statement names. A real program passes a `pg` Pool or Client.
import type { PostgresQueryable } from "@omega/core";

type Row = { namespace: string[]; key: string; value: Record<string, unknown>; created_at: string; updated_at: string; expires_at: number | null };
type Rows = { rows: Record<string, unknown>[] };

export class RecordingClient implements PostgresQueryable {
  readonly statements: { text: string; values: unknown[] }[] = [];
  /** The table survives a new store, as it does in a database. */
  readonly rows = new Map<string, Row>();

  async query(text: string, values: unknown[] = []): Promise<Rows> {
    this.statements.push({ text, values });
    const at = (found: RegExpExecArray | null, group = 1) => (found === null ? undefined : values[Number(found[group]) - 1]);
    if (text.startsWith("CREATE ")) return { rows: [] };
    if (text.startsWith("SELECT max(updated_at)")) {
      const newest = [...this.rows.values()].map((row) => row.updated_at).sort().at(-1);
      return { rows: [{ at: newest ?? null }] };
    }
    if (text.startsWith("INSERT INTO")) {
      const [namespace, key, json, now, expires, clock] = values as [string[], string, string, string, number | null, number];
      const id = JSON.stringify([namespace, key]);
      const existing = this.rows.get(id);
      const keep = existing !== undefined && (existing.expires_at === null || existing.expires_at > clock);
      this.rows.set(id, { namespace, key, value: JSON.parse(json), created_at: keep ? existing.created_at : now, updated_at: now, expires_at: expires });
      return { rows: [] };
    }
    if (text.startsWith("DELETE FROM")) {
      this.rows.delete(JSON.stringify([values[0], values[1]]));
      return { rows: [] };
    }
    if (text.startsWith("WITH swept")) {
      const before = this.rows.size;
      for (const [id, row] of this.rows) if (row.expires_at !== null && row.expires_at <= (values[0] as number)) this.rows.delete(id);
      return { rows: [{ count: before - this.rows.size }] };
    }
    const now = at(/expires_at > \$(\d+)::double precision/.exec(text)) as number;
    const live = [...this.rows.values()].filter((row) => row.expires_at === null || row.expires_at > now);
    if (text.includes("WHERE namespace = $1::text[] AND key = $2")) {
      const row = live.find((item) => JSON.stringify([item.namespace, item.key]) === JSON.stringify([values[0], values[1]]));
      return { rows: row === undefined ? [] : [this.out(row)] };
    }
    const prefix = (at(/namespace\[1:\$\d+::int\] = \$(\d+)::text\[\]/.exec(text)) ?? []) as string[];
    const paging = /LIMIT \$(\d+) OFFSET \$(\d+)$/.exec(text);
    const limit = at(paging, 1) as number, offset = at(paging, 2) as number;
    const under = live.filter((row) => prefix.every((part, index) => row.namespace[index] === part));
    if (text.startsWith("SELECT namespace, key")) {
      const filters = [...text.matchAll(/value -> \$(\d+)::text = \$(\d+)::jsonb/g)]
        .map((found) => [values[Number(found[1]) - 1] as string, values[Number(found[2]) - 1] as string] as const);
      return {
        rows: under.filter((row) => filters.every(([field, json]) => JSON.stringify(row.value[field]) === json))
          .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))
          .slice(offset, offset + limit).map((row) => this.out(row))
      };
    }
    if (text.startsWith("SELECT DISTINCT")) {
      const depth = at(/^SELECT DISTINCT namespace\[1:\$(\d+)::int\]/.exec(text)) as number | undefined;
      const distinct = new Map<string, string[]>();
      for (const row of under) {
        const ns = row.namespace.slice(0, depth);
        distinct.set(JSON.stringify(ns), ns);
      }
      const sorted = [...distinct.values()].sort((a, b) => (a.join("\0") < b.join("\0") ? -1 : 1));
      return { rows: sorted.slice(offset, offset + limit).map((ns) => ({ ns })) };
    }
    throw new Error(`Unexpected statement: ${text}`);
  }

  private out(row: Row): Record<string, unknown> {
    const { expires_at: _expires, ...rest } = row;
    return structuredClone(rest);
  }
}
