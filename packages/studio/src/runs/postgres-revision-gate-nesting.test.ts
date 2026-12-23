// The nesting rule of the revision gates, on a pool that only answers: a gate inside a gate of the same instance is refused.
import { expect, it } from "vitest";
import type { PostgresPool } from "./postgres-connection.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";

const identity = {
  deploymentId: "deployment",
  revision: 1,
  runtimeId: "runtime",
  incarnation: "first",
};

/** Every statement changes one row. `during` runs inside the gate, on its lease write. */
function pool(during: () => Promise<void> = async () => {}): PostgresPool {
  const client = {
    query: async (text: string) => {
      if (text.includes("INSERT INTO studio_runtime_leases")) await during();
      return { rows: [], rowCount: 1 };
    },
    release: () => {},
    on: () => client,
    off: () => client,
  };
  return {
    query: client.query,
    connect: async () => client,
    end: async () => {},
    on: () => client,
  };
}

it("refuses a gate inside a gate of the same store, and lets a gate of another store through", async () => {
  const other = new PostgresRevisionOwnership(pool());
  const own: PostgresRevisionOwnership = new PostgresRevisionOwnership(
    pool(async () => {
      await expect(other.register(identity, 60_000)).resolves.toBe(1);
      await expect(own.register(identity, 60_000)).rejects.toThrow("Revision gates cannot nest");
    }),
  );
  await expect(own.register(identity, 60_000)).resolves.toBe(1);
  await expect(own.register({ ...identity, incarnation: "second" }, 60_000)).resolves.toBe(1);
});
