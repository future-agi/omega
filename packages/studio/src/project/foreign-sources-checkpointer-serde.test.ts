// langgraph.json checkpointer.serde: metadata and execution eligibility only (the bridge child applies the hosted rules); nothing is imported or run here.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { langGraphCheckpointerTTL } from "../langgraph/config.js";
import { discoverStudioProject } from "./manifest.js";
import { importedLangGraphBridge, readForeignSources } from "./foreign-sources.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(checkpointer: unknown) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-checkpointer-serde-"));
  roots.push(root);
  writeFileSync(path.join(root, "agent.py"), "# metadata only; not imported");
  const file = path.join(root, "langgraph.json");
  writeFileSync(file, JSON.stringify({ graphs: { agent: "./agent.py:graph" }, checkpointer }));
  return { root, file };
}
const SERDE = { pickle_fallback: true, allowed_json_modules: [["my_app", "state", "Report"]] };

it("STUDIO-SERDE-ONLY-RUNNABLE: serde alone keeps the bridge executable and sets no sweep", () => {
  const { root, file } = project({ serde: SERDE });
  expect(() => readForeignSources(file)).not.toThrow();
  const imported = importedLangGraphBridge(root, readForeignSources(file).manifest.foreignSources);
  expect(imported?.selection?.id).toBe("agent");
  expect(Object.hasOwn(imported ?? {}, "threadTtl")).toBe(false);
  expect(Object.hasOwn(discoverStudioProject(root), "langgraphThreadTtl")).toBe(false);
  expect(langGraphCheckpointerTTL({ serde: SERDE })).toBeUndefined();
});

it("STUDIO-SERDE-WITH-TTL-KEEPS-SWEEP: ttl beside serde still maps onto the thread sweep", () => {
  const { root, file } = project({ ttl: { default_ttl: 60, sweep_interval_minutes: 10 }, serde: { allowed_json_modules: null } });
  expect(() => readForeignSources(file)).not.toThrow();
  const imported = importedLangGraphBridge(root, readForeignSources(file).manifest.foreignSources);
  expect(imported).toMatchObject({ threadTtl: { ttlMinutes: 60, sweepMinutes: 10 } });
  expect(discoverStudioProject(root)).toMatchObject({ langgraphThreadTtl: { ttlMinutes: 60, sweepMinutes: 10 } });
});

it("STUDIO-SERDE-PROJECT-RUNNABLE: a lone root langgraph.json with serde selects the graph and runs", () => {
  const { root } = project({ serde: { pickle_fallback: false } });
  const source = discoverStudioProject(root);
  expect(source.source).toBe("fallback");
  expect(source.langgraphSelection?.id).toBe("agent");
});

it.each([
  {}, { serde: {} }, { serde: { x: 1 } }, { serde: { pickle_fallback: "yes" } }, { serde: { allowed_json_modules: [["a"]] } },
  { serde: { allowed_json_modules: [[1, 2]] } }, { serde: { allowed_json_modules: "all" } }, { serde: { allowed_json_modules: true } },
  { serde: { allowed_json_modules: [["a", "*"]] } }, { serde: { allowed_json_modules: [["pkg.", "X"]] } },
  { serde: { allowed_json_modules: Array.from({ length: 257 }, () => ["a", "B"]) } },
  { serde: SERDE, other: 1 }, { ttl: { default_ttl: 0 }, serde: SERDE }, { serde: null }, { serde: [] }
])("STUDIO-SERDE-BAD-INSPECTION-ONLY: %j is not runnable", (checkpointer) => {
  const { root, file } = project(checkpointer);
  expect(() => readForeignSources(file)).toThrow('langgraph.json sets "checkpointer"');
  expect(importedLangGraphBridge(root, [{ format: "langgraph", path: "./langgraph.json" }])).toBeUndefined();
});
