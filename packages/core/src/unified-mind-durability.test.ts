import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createFileCapabilityPlane, createLocalUnifiedMind } from "./unified-mind.js";
import { FileLearningStore } from "./learning.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const roots: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-mind-dur-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const cap = (id: string, fitness: number, extra: Record<string, unknown> = {}) => ({ id, goalId: "g", name: id, payload: `P-${id}-${fitness}`, fitness, ...extra });
const learning = (content: string) => ({ agentId: "agent-x", scope: "agent" as const, status: "approved" as const, content, confidence: 0.9, evidenceCount: 1, tags: [] as string[] });

describe("capability plane: file damage", () => {
  it("a corrupt capabilities file is an error on read AND on publish, and the bytes are not overwritten", async () => {
    const file = path.join(tmp(), "capabilities.json");
    const plane = createFileCapabilityPlane(file);
    await plane.publish(cap("good", 0.5));
    const damaged = '[{"id":"good","goalId":"g","name":"good","payload":"P","fitness":0.5},{"id":"tru';
    writeFileSync(file, damaged);
    await expect(plane.recall(5)).rejects.toThrow(/capabilit/i);
    expect(() => plane.all()).toThrow(/capabilit/i);
    await expect(plane.publish(cap("new", 0.9))).rejects.toThrow(/capabilit/i);
    expect(readFileSync(file, "utf8")).toBe(damaged);
  });

  it("a file that parses but is not a capability array is refused the same way, never reset to []", async () => {
    const file = path.join(tmp(), "capabilities.json");
    writeFileSync(file, JSON.stringify({ capabilities: [cap("x", 1)] }));
    const plane = createFileCapabilityPlane(file);
    await expect(plane.publish(cap("y", 1))).rejects.toThrow(/capabilit/i);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ capabilities: [cap("x", 1)] });
  });

  it("a missing file is an empty plane; the first publish creates it (and its directory)", async () => {
    const file = path.join(tmp(), "nested", "deeper", "capabilities.json");
    const plane = createFileCapabilityPlane(file);
    expect(await plane.recall(5)).toEqual([]);
    expect(plane.all()).toEqual([]);
    await plane.publish(cap("a", 0.1));
    expect((await plane.recall(5)).map((c) => c.id)).toEqual(["a"]);
  });

  it("publish rejects a capability that would poison the ordering: blank id, non-finite fitness", async () => {
    const plane = createFileCapabilityPlane(path.join(tmp(), "c.json"));
    for (const bad of [cap("", 0.5), cap("  ", 0.5), cap("n", Number.NaN), cap("i", Number.POSITIVE_INFINITY), { ...cap("f", 0.5), fitness: "high" as never }]) {
      await expect(plane.publish(bad as never)).rejects.toThrow(typeof bad.id === "string" && bad.id.trim().length > 0 ? RangeError : TypeError);
    }
    expect(plane.all()).toEqual([]);
  });
});

describe("capability plane: atomic publish", () => {
  it("publishes by rename: the file is whole after every publish and no .tmp or partial file is left", async () => {
    const dir = tmp();
    const file = path.join(dir, "c.json");
    const plane = createFileCapabilityPlane(file);
    for (let i = 0; i < 15; i++) {
      await plane.publish(cap(`c${i}`, i / 15));
      expect(JSON.parse(readFileSync(file, "utf8"))).toHaveLength(i + 1);
    }
    expect(readdirSync(dir).filter((name) => name !== "c.json" && !name.endsWith(".lock"))).toEqual([]);
  });
});

describe("capability plane: ordering and boundaries", () => {
  it("recall orders by fitness descending, ties by id, and clamps limit to [0, size]", async () => {
    const plane = createFileCapabilityPlane(path.join(tmp(), "c.json"));
    for (const [id, f] of [["b", 0.5], ["a", 0.5], ["c", 0.9], ["d", 0.1]] as const) await plane.publish(cap(id, f));
    expect((await plane.recall(10)).map((c) => c.id)).toEqual(["c", "a", "b", "d"]);
    expect((await plane.recall(2)).map((c) => c.id)).toEqual(["c", "a"]);
    for (const limit of [0, -3, Number.NaN]) expect(await plane.recall(limit)).toEqual([]);
  });

  it("an equal-fitness republish keeps the first version; a higher one replaces; a lower one is ignored", async () => {
    const plane = createFileCapabilityPlane(path.join(tmp(), "c.json"));
    await plane.publish(cap("c", 0.5, { payload: "FIRST" }));
    await plane.publish(cap("c", 0.5, { payload: "TIE" }));
    await plane.publish(cap("c", 0.4, { payload: "LOWER" }));
    expect(plane.all()[0]!.payload).toBe("FIRST");
    await plane.publish(cap("c", 0.51, { payload: "HIGHER" }));
    expect(plane.all()).toHaveLength(1);
    expect(plane.all()[0]!.payload).toBe("HIGHER");
  });

  it("same-process parallel publishes of distinct ids all land (no lost update)", async () => {
    const plane = createFileCapabilityPlane(path.join(tmp(), "c.json"));
    await Promise.all(Array.from({ length: 40 }, (_, i) => plane.publish(cap(`p${i}`, i / 100))));
    expect(plane.all()).toHaveLength(40);
  });
});

describe("learning store: file damage and loss", () => {
  it("a corrupt learning file fails closed on every operation and is left as it was", async () => {
    const file = path.join(tmp(), "learning.json");
    const store = new FileLearningStore(file);
    await store.capture(learning("first lesson"));
    const damaged = "[{\"id\":\"x\"";
    writeFileSync(file, damaged);
    const fresh = new FileLearningStore(file);
    await expect(fresh.list()).rejects.toThrow(/learning/i);
    await expect(fresh.capture(learning("second"))).rejects.toThrow(/learning/i);
    expect(readFileSync(file, "utf8")).toBe(damaged);
  });

  it("a learning file that is valid JSON but not an array is refused, not overwritten with a fresh list", async () => {
    const file = path.join(tmp(), "learning.json");
    writeFileSync(file, JSON.stringify({ items: [1, 2, 3] }));
    const store = new FileLearningStore(file);
    await expect(store.capture(learning("x"))).rejects.toThrow(/array|learning/i);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ items: [1, 2, 3] });
  });

  it("entries this version cannot read are carried through every write, never dropped", async () => {
    const file = path.join(tmp(), "learning.json");
    const store = new FileLearningStore(file);
    const kept = await store.capture(learning("known lesson"));
    const onDisk = JSON.parse(readFileSync(file, "utf8")) as unknown[];
    const future = { id: "from-the-future", schemaV: 9, blob: [1, 2, 3] };
    writeFileSync(file, JSON.stringify([...onDisk, future]));
    const next = new FileLearningStore(file);
    await next.capture(learning("another lesson"));
    await next.delete(kept.id);
    const after = JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, unknown>>;
    expect(after.some((e) => e.id === "from-the-future" && e.schemaV === 9)).toBe(true);
    expect((await next.list()).map((i) => i.content)).toEqual(["another lesson"]);
  });

  it("two stores on one file see each other's writes (no stale in-process cache) and none is lost", async () => {
    const file = path.join(tmp(), "learning.json");
    const a = new FileLearningStore(file);
    const b = new FileLearningStore(file);
    await a.capture(learning("from a"));
    await b.capture(learning("from b"));
    await a.capture(learning("from a again"));
    expect((await b.list()).map((i) => i.content).sort()).toEqual(["from a", "from a again", "from b"]);
    const item = (await a.list()).find((i) => i.content === "from b")!;
    expect(await a.delete(item.id)).toBe(true);
    expect(await b.delete(item.id)).toBe(false);
    expect((await b.list())).toHaveLength(2);
  });

  it("parallel captures through one store all land with distinct ids", async () => {
    const store = new FileLearningStore(path.join(tmp(), "learning.json"));
    const saved = await Promise.all(Array.from({ length: 30 }, (_, i) => store.capture(learning(`lesson ${i}`))));
    expect(new Set(saved.map((s) => s.id)).size).toBe(30);
    expect(await store.list()).toHaveLength(30);
  });
});

/** Run a TS snippet as its own OS process (a real second writer). */
function runWriter(script: string, args: string[]): Promise<{ code: number | null; stderr: string }> {
  const file = path.join(tmp(), "writer.mts");
  writeFileSync(file, script);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", file, ...args], { cwd: path.resolve(here, ".."), stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

describe("unified mind: separate writer processes share one root", () => {
  it("3 processes x (20 capabilities + 20 lessons + 10 memories) lose nothing", { timeout: 120_000 }, async () => {
    const root = tmp();
    const src = JSON.stringify(path.join(here, "unified-mind.ts"));
    const script = `
      import { createLocalUnifiedMind } from ${src};
      const [root, who] = process.argv.slice(2);
      const mind = createLocalUnifiedMind(root);
      for (let i = 0; i < 20; i++) {
        await mind.capabilities.publish({ id: who + "-" + i, goalId: "g", name: "n", payload: "p", fitness: i / 20 });
        await mind.learning.capture({ agentId: "agent-" + who, scope: "agent", status: "approved", content: who + " lesson " + i, confidence: 0.5, evidenceCount: 1, tags: [] });
        if (i % 2 === 0) await mind.memory.put({ scope: "agent", agentId: "agent-" + who, content: who + " memory " + i, tags: [], importance: 0.5 });
      }
    `;
    const results = await Promise.all(["a", "b", "c"].map((who) => runWriter(script, [root, who])));
    // node prints an ExperimentalWarning for sqlite-free code paths too; only a real failure matters
    expect(results.map((r) => /Error|Timed out/.test(r.stderr) ? r.stderr : "")).toEqual(["", "", ""]);
    expect(results.map((r) => r.code)).toEqual([0, 0, 0]);
    const mind = createLocalUnifiedMind(root);
    expect(mind.capabilities.all()).toHaveLength(60);
    expect(await mind.learning.list()).toHaveLength(60);
    expect(await mind.memory.list()).toHaveLength(30);
  });
});

describe("unified mind: restart and options", () => {
  it("re-opening restores memory writer provenance; stampProvenance:false stores none", async () => {
    const root = tmp();
    const stamped = createLocalUnifiedMind(root, { writerAgentId: "writer-1" });
    await stamped.memory.put({ scope: "agent", agentId: "writer-1", content: "stamped fact", tags: [], importance: 0.5 });
    const rec = (await createLocalUnifiedMind(root).memory.list()).find((r) => r.content === "stamped fact")!;
    expect(JSON.stringify(rec.metadata)).toContain("unified-mind");
    expect(JSON.stringify(rec.metadata)).toContain("writer-1");
    const plainRoot = tmp();
    const plain = createLocalUnifiedMind(plainRoot, { stampProvenance: false });
    await plain.memory.put({ scope: "agent", agentId: "w", content: "plain fact", tags: [], importance: 0.5 });
    const plainRec = (await createLocalUnifiedMind(plainRoot, { stampProvenance: false }).memory.list())[0]!;
    expect(JSON.stringify(plainRec.metadata ?? {})).not.toContain("unified-mind");
  });

  it("a memory write the gate refuses (agent scope without agentId) writes nothing", async () => {
    const mind = createLocalUnifiedMind(tmp());
    await expect(mind.memory.put({ scope: "agent", content: "ownerless", tags: [], importance: 0.5 } as never)).rejects.toThrow(/agent/i);
    expect(await mind.memory.list()).toEqual([]);
  });

  it("the capability plane is shared across minds opened on the same root, and independent across roots", async () => {
    const [r1, r2] = [tmp(), tmp()];
    await createLocalUnifiedMind(r1).capabilities.publish(cap("shared", 0.7));
    expect((await createLocalUnifiedMind(r1).capabilities.recall(5)).map((c) => c.id)).toEqual(["shared"]);
    expect(await createLocalUnifiedMind(r2).capabilities.recall(5)).toEqual([]);
  });
});
