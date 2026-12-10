import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MachineError } from "./types.js";
import {
  isNodeAlive,
  isServingNodeRecord,
  parseCachedTemplates,
  validateNodeHeartbeat,
  MAX_NODE_CACHED_TEMPLATES,
  type NodeHeartbeatInput
} from "./node-registry.js";
import { createNodeRegistrySqliteStore } from "./node-registry-sqlite.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "omega-node-registry-sqlite-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const hb = (over: Partial<NodeHeartbeatInput> = {}): NodeHeartbeatInput => ({
  nodeId: "n1", region: "r1", capacity: 10, activeTenants: 2, cachedTemplates: ["t1"], endpoint: "http://n1:8080", nowMs: 1000, ...over
});

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(MachineError);
    return (error as MachineError).code;
  }
  throw new Error("expected MachineError");
}

describe("validateNodeHeartbeat", () => {
  it("dedupes templates keeping order, trims the endpoint, copies defensively", () => {
    const v = validateNodeHeartbeat(hb({ cachedTemplates: ["b", "a", "b"], endpoint: "  http://x  " }));
    expect(v.cachedTemplates).toEqual(["b", "a"]);
    expect(v.endpoint).toBe("http://x");
  });

  it.each([
    ["null", null],
    ["negative capacity", hb({ capacity: -1 })],
    ["fractional tenants", hb({ activeTenants: 1.5 })],
    ["templates not an array", hb({ cachedTemplates: "t" as never })],
    ["too many templates", hb({ cachedTemplates: Array.from({ length: MAX_NODE_CACHED_TEMPLATES + 1 }, (_, i) => `t${i}`) })],
    ["blank endpoint", hb({ endpoint: "   " })],
    ["endpoint whitespace", hb({ endpoint: "http://a b" })],
    ["endpoint control char", hb({ endpoint: "http://a\u0007b" })],
    ["huge endpoint", hb({ endpoint: "h".repeat(3000) })],
    ["negative clock", hb({ nowMs: -5 })],
    ["fractional clock", hb({ nowMs: 1.5 })]
  ])("refuses %s", (_name, input) => {
    expect(codeOf(() => validateNodeHeartbeat(input as never))).toBe("invalid_options");
  });

  it("isNodeAlive is inclusive at the window edge and validates its inputs", () => {
    const record = { heartbeatAtMs: 1000 } as never;
    expect(isNodeAlive(record, 1500, 500)).toBe(true);
    expect(isNodeAlive(record, 1501, 500)).toBe(false);
    expect(codeOf(() => isNodeAlive(record, 1500, 0))).toBe("invalid_options");
    expect(codeOf(() => isNodeAlive(record, -1, 10))).toBe("invalid_options");
  });

  it("isServingNodeRecord rejects each missing or mistyped field", () => {
    const store = createNodeRegistrySqliteStore({ databasePath: ":memory:" });
    const good = store.registerNode(hb());
    store.close?.();
    expect(isServingNodeRecord(good)).toBe(true);
    for (const bad of [null, "x", { ...good, protocol: "other" }, { ...good, nodeId: "" }, { ...good, capacity: 1.5 }, { ...good, cachedTemplates: [1] }, { ...good, draining: 1 }, { ...good, heartbeatAtMs: Number.NaN }]) {
      expect(isServingNodeRecord(bad)).toBe(false);
    }
  });

  it("parseCachedTemplates refuses invalid JSON and non-arrays", () => {
    expect(parseCachedTemplates('["a"]', "ctx")).toEqual(["a"]);
    expect(codeOf(() => parseCachedTemplates("{", "ctx"))).toBe("corrupt_state");
    expect(codeOf(() => parseCachedTemplates('{"a":1}', "ctx"))).toBe("corrupt_state");
    expect(codeOf(() => parseCachedTemplates('["a",""]', "ctx"))).toBe("corrupt_state");
    expect(codeOf(() => parseCachedTemplates(undefined, "ctx"))).toBe("corrupt_state");
  });
});

describe("sqlite node registry (real file)", () => {
  it("register resets draining and re-stamps registration; heartbeat keeps both", () => {
    const file = path.join(dir, "nodes.db");
    const store = createNodeRegistrySqliteStore({ databasePath: file });
    try {
      const first = store.registerNode(hb({ nowMs: 100 }));
      expect(first).toMatchObject({ draining: false, registeredAtMs: 100, heartbeatAtMs: 100 });
      store.markDraining("n1");
      const beat = store.heartbeat(hb({ nowMs: 200, activeTenants: 7, cachedTemplates: ["t1", "t2"] }));
      expect(beat).toMatchObject({ draining: true, registeredAtMs: 100, heartbeatAtMs: 200, activeTenants: 7, cachedTemplates: ["t1", "t2"] });
      const redeploy = store.registerNode(hb({ nowMs: 300 }));
      expect(redeploy).toMatchObject({ draining: false, registeredAtMs: 300 });
      expect(store.markDraining("n1", false).draining).toBe(false);
    } finally {
      store.close?.();
    }
  });

  it("an unknown node's heartbeat auto-registers it; markDraining of a stranger is a typed error", () => {
    const store = createNodeRegistrySqliteStore({ databasePath: path.join(dir, "n.db") });
    try {
      expect(store.heartbeat(hb({ nodeId: "stray" })).nodeId).toBe("stray");
      expect(codeOf(() => store.markDraining("nobody"))).toBe("unknown_node");
      expect(codeOf(() => store.markDraining("   "))).toBe("invalid_id");
    } finally {
      store.close?.();
    }
  });

  it("listAlive honours the window (draining nodes included), listAll shows stale ones, order is by id", () => {
    const store = createNodeRegistrySqliteStore({ databasePath: ":memory:" });
    try {
      store.registerNode(hb({ nodeId: "b", nowMs: 1000 }));
      store.registerNode(hb({ nodeId: "a", nowMs: 400 }));
      store.registerNode(hb({ nodeId: "c", nowMs: 1000 }));
      store.markDraining("c");
      expect(store.listAlive(500, 1000).map((n) => n.nodeId)).toEqual(["b", "c"]);
      expect(store.listAll().map((n) => n.nodeId)).toEqual(["a", "b", "c"]);
      expect(codeOf(() => store.listAlive(0, 1000))).toBe("invalid_options");
    } finally {
      store.close?.();
    }
  });

  it("state is durable across reopen, and a closed store refuses every verb", () => {
    const file = path.join(dir, "d.db");
    const one = createNodeRegistrySqliteStore({ databasePath: file });
    one.registerNode(hb());
    one.close?.();
    expect(codeOf(() => one.listAll())).toBe("store_unavailable");
    one.close?.();
    const two = createNodeRegistrySqliteStore({ databasePath: file });
    try {
      expect(two.listAll().map((n) => n.nodeId)).toEqual(["n1"]);
    } finally {
      two.close?.();
    }
  });

  it("a row corrupted behind the registry's back is reported as corrupt_state, naming the column", () => {
    const file = path.join(dir, "c.db");
    const store = createNodeRegistrySqliteStore({ databasePath: file });
    store.registerNode(hb({ nodeId: "ok" }));
    store.registerNode(hb({ nodeId: "bad" }));
    const raw = new DatabaseSync(file);
    raw.exec("UPDATE omega_machine_nodes SET cached_templates = '{not json' WHERE node_id = 'bad'");
    try {
      expect(codeOf(() => store.listAll())).toBe("corrupt_state");
      raw.exec("UPDATE omega_machine_nodes SET cached_templates = '[]', capacity = 'lots' WHERE node_id = 'bad'");
      expect(() => store.listAll()).toThrow(/column capacity/u);
      raw.exec("UPDATE omega_machine_nodes SET capacity = 1, endpoint = '' WHERE node_id = 'bad'");
      expect(() => store.listAll()).toThrow(/column endpoint/u);
      raw.exec("DELETE FROM omega_machine_nodes WHERE node_id = 'bad'");
      expect(store.listAll().map((n) => n.nodeId)).toEqual(["ok"]);
    } finally {
      raw.close();
      store.close?.();
    }
  });

  it("opening against a database another connection holds locked retries, then fails loudly if the lock never clears", () => {
    const file = path.join(dir, "locked.db");
    const holder = new DatabaseSync(file);
    holder.exec("PRAGMA journal_mode = DELETE; CREATE TABLE x(a); BEGIN EXCLUSIVE;");
    const started = Date.now();
    try {
      expect(() => createNodeRegistrySqliteStore({ databasePath: file, timeoutMs: 10 })).toThrow(/locked|busy/iu);
      // 12 bounded attempts with a jittered sleep between them: it did retry rather than fail at once
      expect(Date.now() - started).toBeGreaterThan(500);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    const store = createNodeRegistrySqliteStore({ databasePath: file });
    expect(store.listAll()).toEqual([]);
    store.close?.();
  }, 60_000);

  it("a lock held by ANOTHER PROCESS that clears during the retry window lets the open succeed", async () => {
    const file = path.join(dir, "clears.db");
    const setup = new DatabaseSync(file);
    setup.exec("PRAGMA journal_mode = DELETE; CREATE TABLE x(a);");
    setup.close();
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]);
         db.exec("BEGIN EXCLUSIVE"); console.log("locked"); setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, 700);`,
        file
      ],
      { stdio: ["ignore", "pipe", "inherit"] }
    );
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once("data", () => resolve());
      child.once("error", reject);
    });
    const started = Date.now();
    const store = createNodeRegistrySqliteStore({ databasePath: file, timeoutMs: 10 });
    try {
      expect(Date.now() - started).toBeGreaterThan(300);
      store.registerNode(hb());
      expect(store.listAll()).toHaveLength(1);
    } finally {
      store.close?.();
      child.kill();
    }
  }, 60_000);
});
