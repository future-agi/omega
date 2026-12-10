// Test plumbing for the LanceDB examples: an in-process stand-in for the slice of `@lancedb/lancedb`
// the store uses (connect, tables, filtered queries, deletes and merge-insert), written for these
// docs. Tables live in memory, keyed by the URI, so a second `connect` to the same URI sees them. It
// evaluates only the filter shapes this store writes. It is not LanceDB: the store's conformance
// suite runs against the real package by hand. Pages never show this file.
import type { LanceDbConnection, LanceDbTable } from "@omega/memory";

type Row = Record<string, unknown>;

export const databases = new Map<string, Map<string, Row[]>>();

function literal(raw: string): string {
  return raw.slice(1, -1).replace(/''/g, "'");
}

function matches(row: Row, predicate: string): boolean {
  return predicate.split(" AND ").every((clause) => {
    const list = /^(\w+) IN \((.*)\)$/.exec(clause);
    if (list !== null) return (list[2]!.match(/'(?:[^']|'')*'/g) ?? []).map(literal).includes(String(row[list[1]!]));
    const equal = /^(\w+) = ('(?:[^']|'')*')$/.exec(clause);
    if (equal === null) throw new Error(`stand-in cannot read filter: ${clause}`);
    return row[equal[1]!] === literal(equal[2]!);
  });
}

function table(rows: Row[]): LanceDbTable {
  return {
    query() {
      let predicate: string | undefined;
      const builder = {
        where(next: string) {
          predicate = next;
          return builder;
        },
        async toArray() {
          return rows.filter((row) => predicate === undefined || matches(row, predicate)).map((row) => ({ ...row }));
        }
      };
      return builder;
    },
    async delete(predicate: string) {
      for (let i = rows.length - 1; i >= 0; i -= 1) if (matches(rows[i]!, predicate)) rows.splice(i, 1);
    },
    mergeInsert(on: string) {
      const builder = {
        whenMatchedUpdateAll: () => builder,
        whenNotMatchedInsertAll: () => builder,
        async execute(incoming: readonly Row[]) {
          for (const row of incoming) {
            const at = rows.findIndex((existing) => existing[on] === row[on]);
            if (at >= 0) rows[at] = { ...row };
            else rows.push({ ...row });
          }
        }
      };
      return builder;
    }
  };
}

export async function connect(uri: string): Promise<LanceDbConnection> {
  const tables = databases.get(uri) ?? new Map<string, Row[]>();
  databases.set(uri, tables);
  return {
    async tableNames() {
      return [...tables.keys()];
    },
    async openTable(name: string) {
      const rows = tables.get(name);
      if (rows === undefined) throw new Error(`Table '${name}' was not found`);
      return table(rows);
    },
    async createTable(name: string, rows: readonly Row[]) {
      const copy = rows.map((row) => ({ ...row }));
      tables.set(name, copy);
      return table(copy);
    }
  };
}
