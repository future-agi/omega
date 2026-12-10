import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { MySqlMemoryStore } from "./memory-mysql.js";
import { createMySqlClient, type MySqlClientOptions } from "./memory-mysql-client.js";
import { hexLiteral } from "./memory-mysql-protocol.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/**
 * MySQL against a LIVE daemon. Gated on REACHABILITY: with no server answering, every test SKIPS
 * visibly rather than passing — a green suite that never opened a socket is the failure mode this
 * program's docker suites exist to refuse.
 *
 *   docker run -d --name omega-integrations-mysql --memory 1g -p 127.0.0.1:53306:3306 \
 *     -e MYSQL_ROOT_PASSWORD=omega-conformance -e MYSQL_DATABASE=omega_memory \
 *     mysql:8 --mysql-native-password=ON
 *   CREATE USER 'omega'@'%' IDENTIFIED WITH caching_sha2_password BY 'omega-conformance';
 *   CREATE USER 'omega_native'@'%' IDENTIFIED WITH mysql_native_password BY 'omega-conformance';
 *
 * `--mysql-native-password=ON` is required by MySQL 8.4, which ships the plugin DEACTIVATED
 * (`CREATE USER ... IDENTIFIED WITH mysql_native_password` fails with `Plugin 'mysql_native_password'
 * is not loaded`). The flag exists only so the fallback auth path can be exercised against a real
 * server rather than asserted from unit vectors. MySQL 9 removed the plugin outright: against a 9.x
 * server, start without the flag and without `omega_native`, and the fallback test skips itself.
 *
 * The first test is the equivalence evidence: the shared conformance kit (`runMemoryStoreConformance`)
 * against the live server, the bar the pgvector, Qdrant and Chroma suites hold.
 */

const HOST = process.env.OMEGA_TEST_MYSQL_HOST ?? "127.0.0.1";
const PORT = Number(process.env.OMEGA_TEST_MYSQL_PORT ?? 53306);
const DATABASE = process.env.OMEGA_TEST_MYSQL_DB ?? "omega_memory";
const USER = process.env.OMEGA_TEST_MYSQL_USER ?? "omega";
const NATIVE_USER = process.env.OMEGA_TEST_MYSQL_NATIVE_USER ?? "omega_native";
const PASSWORD = process.env.OMEGA_TEST_MYSQL_PASSWORD ?? "omega-conformance";
const ROOT_PASSWORD = process.env.OMEGA_TEST_MYSQL_ROOT_PASSWORD ?? "omega-conformance";

const options = (extra: Partial<MySqlClientOptions> = {}): MySqlClientOptions => ({
  host: HOST,
  port: PORT,
  user: USER,
  password: PASSWORD,
  database: DATABASE,
  ...extra
});

let reachable = false;
/** The server's major version, read in `beforeAll`; 0 when unknown. */
let serverMajor = 0;
const created: string[] = [];

/** Clear the server's SHA-2 password cache, so the NEXT connection must take full authentication.
 * Without this the auth-path tests measure whichever path a previous test happened to warm. */
async function flushPrivileges(): Promise<void> {
  const root = createMySqlClient({ host: HOST, port: PORT, user: "root", password: ROOT_PASSWORD });
  try {
    await root.query("FLUSH PRIVILEGES");
  } finally {
    await root.close?.();
  }
}

beforeAll(async () => {
  try {
    const client = createMySqlClient(options());
    const result = await Promise.race([
      client.query("SELECT 1"),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 15_000))
    ]);
    reachable = result.rows.length === 1;
    const version = await client.query("SELECT VERSION()");
    serverMajor = Number.parseInt(version.rows[0]?.[0]?.toString("utf8") ?? "", 10) || 0;
    await client.close?.();
  } catch {
    reachable = false;
  }
});

afterAll(async () => {
  if (!reachable || created.length === 0) {
    return;
  }
  const client = createMySqlClient(options());
  for (const prefix of created) {
    for (const suffix of ["records", "vectors"]) {
      await client.query(`DROP TABLE IF EXISTS \`${prefix}_${suffix}\``).catch(() => undefined);
    }
  }
  await client.close?.();
});

let counter = 0;
async function openStore(extra: Partial<MySqlClientOptions> = {}): Promise<MySqlMemoryStore> {
  counter += 1;
  const prefix = `dt_mysql_${process.pid}_${counter}`;
  created.push(prefix);
  return MySqlMemoryStore.open({
    embedder: createForgeEmbedder(16),
    lexical: null,
    tablePrefix: prefix,
    mysql: options(extra)
  });
}

function record(id: string, content: string): MemoryRecord {
  return {
    id,
    scope: "agent",
    agentId: "agent-docker",
    content,
    tags: [],
    importance: 0.5,
    createdAt: "2026-08-12T00:00:00.000Z",
    updatedAt: "2026-08-12T00:00:00.000Z"
  } as MemoryRecord;
}

const EMBEDDER = createForgeEmbedder(32);

describe("MySqlMemoryStore conformance (real server)", () => {
  it("meets the full bar through the shared kit: byte-identical, falsifiers red, canary fires, clamp holds", async ({ skip }) => {
    if (!reachable) {
      skip();
      return;
    }
    let kitCounter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "mysql",
        legs: "options",
        create: async (legs, bundle) => {
          kitCounter += 1;
          const prefix = `kit_mysql_${process.pid}_${kitCounter}`;
          created.push(prefix);
          const store = await MySqlMemoryStore.open({ ...legs, tablePrefix: prefix, mysql: options() });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: one component of one persisted vector, nudged from OUTSIDE the
        // store, in every space that holds the record.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const raw = createMySqlClient(options());
          try {
            const rows = (await raw.query(`SELECT HEX(\`space\`), HEX(\`vec\`) FROM \`${prefix}_vectors\` WHERE \`rid\` = ${hexLiteral(recordId)}`)).rows;
            for (const row of rows) {
              const space = Buffer.from(row[0]?.toString("utf8") ?? "", "hex").toString("utf8");
              const vector = JSON.parse(Buffer.from(row[1]?.toString("utf8") ?? "", "hex").toString("utf8")) as number[];
              vector[0] = (vector[0] ?? 0) + 1e-9;
              await raw.query(
                `UPDATE \`${prefix}_vectors\` SET \`vec\` = ${hexLiteral(JSON.stringify(vector))} WHERE \`space\` = ${hexLiteral(space)} AND \`rid\` = ${hexLiteral(recordId)}`
              );
            }
            return rows.length > 0;
          } finally {
            await raw.close?.();
          }
        },
        dispose: async (store) => {
          await (store as MySqlMemoryStore).close();
        }
      },
      { embedder: EMBEDDER, graph: true, lexical: true }
    );

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS");
    expect(report.arms.find((arm) => arm.arm === "base")?.identical).toBe(true);
    for (const falsifier of ["F-seed-perturb", "F-embed-perturb-1e-9", "F-stored-perturb"]) {
      const arm = report.arms.find((candidate) => candidate.arm === falsifier);
      expect(arm?.identical, `${falsifier} must go red`).toBe(false);
    }
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    const clamp = report.worlds.find((world) => world.world === "CLAMP");
    expect(clamp?.leaks).toBe(0);
    expect(clamp?.hostileCalls ?? 0).toBeGreaterThan(0);
  }, 240_000);
});

describe("MySqlMemoryStore against a live MySQL", () => {
  it("takes the FULL RSA auth path on a cold cache and the FAST path once warm", async ({ skip }) => {
    if (!reachable) {
      skip();
      return;
    }
    await flushPrivileges();
    const cold = createMySqlClient(options());
    await cold.query("SELECT 1");
    expect(cold.authPath).toBe("caching_sha2_password/full-rsa");
    await cold.close?.();

    const warm = createMySqlClient(options());
    await warm.query("SELECT 1");
    expect(warm.authPath).toBe("caching_sha2_password/fast");
    await warm.close?.();
  });

  it("authenticates over TLS with the password in the clear — the azure_mysql shape", async ({ skip }) => {
    if (!reachable) {
      skip();
      return;
    }
    await flushPrivileges();
    const client = createMySqlClient(options({ tls: { rejectUnauthorized: false } }));
    const cipher = await client.query("SHOW STATUS LIKE 'Ssl_cipher'");
    // The connection is genuinely encrypted — the server names the cipher it negotiated.
    expect(cipher.rows[0]?.[1]?.toString("utf8").length).toBeGreaterThan(0);
    expect(client.authPath).toBe("caching_sha2_password/full-cleartext-tls");
    await client.close?.();
  });

  it("falls back to mysql_native_password when the server asks it to", async ({ skip }) => {
    if (!reachable) {
      skip();
      return;
    }
    if (serverMajor >= 9) {
      skip(`MySQL ${serverMajor}.x removed the mysql_native_password plugin, so no user can take this path`);
      return;
    }
    // The handshake names the SERVER's default (caching_sha2_password); this user's plugin only
    // surfaces as an AuthSwitchRequest, which is the path under test.
    const client = createMySqlClient(options({ user: NATIVE_USER }));
    const who = await client.query("SELECT USER()");
    expect(who.rows[0]?.[0]?.toString("utf8")).toContain(NATIVE_USER);
    expect(client.authPath).toBe("mysql_native_password");
    await client.close?.();
  });

  it("REFUSES a wrong password — the auth arm can go red", async ({ skip }) => {
    if (!reachable) {
      skip();
      return;
    }
    const client = createMySqlClient(options({ password: "not-the-password" }));
    await expect(client.query("SELECT 1")).rejects.toThrow(/Access denied/);
    await client.close?.();
  });

  it("round-trips adversarial values byte-identically through the hex path", async ({ skip }) => {
    if (!reachable) {
      skip();
      return;
    }
    const store = await openStore();
    const samples = [
      "0.12345678901234568",
      "1e-9",
      "é — non-ASCII",
      "quote ' and \\backslash\\ and \"double\"",
      "newline\nand\ttab",
      "🧪 outside the BMP",
      "'; DROP TABLE dt_mysql; --"
    ];
    for (let i = 0; i < samples.length; i += 1) {
      await store.putExact(record(`sample-${i}`, samples[i] ?? ""));
    }
    const loaded = await store.list();
    expect(loaded.map((row) => row.content)).toEqual(samples);
    await store.close();
  });

  it("keeps insertion order across a REOPEN, having learned nothing (seq is the DATABASE's)", async ({ skip }) => {
    if (!reachable) {
      skip();
      return;
    }
    counter += 1;
    const prefix = `dt_mysql_${process.pid}_reopen_${counter}`;
    created.push(prefix);
    const first = await MySqlMemoryStore.open({ embedder: null, lexical: null, tablePrefix: prefix, mysql: options() });
    for (const id of ["zulu", "alpha", "mike"]) {
      await first.putExact(record(id, `content ${id}`));
    }
    await first.close();

    const second = await MySqlMemoryStore.open({ embedder: null, lexical: null, tablePrefix: prefix, mysql: options() });
    expect((await second.list()).map((row) => row.id)).toEqual(["zulu", "alpha", "mike"]);
    await second.close();
  });

  it("survives a restart of the STORE with its vectors intact, re-embedding zero records", async ({ skip }) => {
    if (!reachable) {
      skip();
      return;
    }
    counter += 1;
    const prefix = `dt_mysql_${process.pid}_vectors_${counter}`;
    created.push(prefix);
    const embedder = createForgeEmbedder(16);
    const first = await MySqlMemoryStore.open({ embedder, lexical: null, tablePrefix: prefix, mysql: options() });
    for (const id of ["v1", "v2", "v3"]) {
      await first.putExact(record(id, `vectorised content ${id}`));
    }
    expect(await first.indexVectors()).toBe(3);
    await first.close();

    const second = await MySqlMemoryStore.open({ embedder, lexical: null, tablePrefix: prefix, mysql: options() });
    // Zero: the vectors persisted, so a reopened store re-embeds nothing.
    expect(await second.indexVectors()).toBe(0);
    const served = await second.vectorSearch({ text: "vectorised content v2", recordIds: ["v1", "v2", "v3"] } as never);
    expect(served?.matches).toHaveLength(3);
    await second.close();
  });

  it("never serves a vector embedded in ANOTHER embedder's space", async ({ skip }) => {
    if (!reachable) {
      skip();
      return;
    }
    counter += 1;
    const prefix = `dt_mysql_${process.pid}_space_${counter}`;
    created.push(prefix);
    const wide = await MySqlMemoryStore.open({ embedder: createForgeEmbedder(16), lexical: null, tablePrefix: prefix, mysql: options() });
    await wide.putExact(record("shared", "a record embedded twice"));
    await wide.indexVectors();
    await wide.close();

    // The space is the embedder's ID, not its dimension — `createForgeEmbedder` returns the same id
    // at every width, so the id is overridden here exactly as `memory-sqlite-vector.test.ts` does it.
    const otherSpace = { ...createForgeEmbedder(8), id: "mysql-other-space" };
    const narrow = await MySqlMemoryStore.open({ embedder: otherSpace, lexical: null, tablePrefix: prefix, mysql: options() });
    const before = await narrow.vectorSearch({ text: "a record embedded twice", recordIds: ["shared"] } as never);
    expect(before?.matches ?? []).toEqual([]);
    expect(await narrow.indexVectors()).toBe(1);
    const after = await narrow.vectorSearch({ text: "a record embedded twice", recordIds: ["shared"] } as never);
    expect(after?.matches[0]?.vector).toHaveLength(8);
    await narrow.close();
  });

  it("deletes a record out of every space in ONE statement", async ({ skip }) => {
    if (!reachable) {
      skip();
      return;
    }
    counter += 1;
    const prefix = `dt_mysql_${process.pid}_delete_${counter}`;
    created.push(prefix);
    const store = await MySqlMemoryStore.open({ embedder: createForgeEmbedder(16), lexical: null, tablePrefix: prefix, mysql: options() });
    await store.putExact(record("doomed", "about to be deleted"));
    await store.indexVectors();
    const raw = createMySqlClient(options());
    await raw.query(
      `INSERT INTO \`${prefix}_vectors\` (\`space\`, \`rid\`, \`vec\`) VALUES (${hexLiteral("another-space")}, ${hexLiteral("doomed")}, ${hexLiteral("[0]")})`
    );
    expect(await store.delete("doomed")).toBe(true);
    const left = await raw.query(`SELECT COUNT(*) FROM \`${prefix}_vectors\` WHERE \`rid\` = ${hexLiteral("doomed")}`);
    expect(left.rows[0]?.[0]?.toString("utf8")).toBe("0");
    await raw.close?.();
    await store.close();
  });
});
