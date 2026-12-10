// langgraph.json checkpointer.ttl: metadata and execution eligibility only; nothing is imported or run here.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { discoverStudioProject } from "./manifest.js";
import { importedLangGraphBridge, readForeignSources } from "./foreign-sources.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(checkpointer?: unknown, extension = "py", extra: Record<string, unknown> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-checkpointer-ttl-"));
  roots.push(root);
  writeFileSync(path.join(root, `agent.${extension}`), "# metadata only; never imported");
  const file = path.join(root, "langgraph.json");
  writeFileSync(file, JSON.stringify({ graphs: { agent: `./agent.${extension}:graph` }, ...extra,
    ...(checkpointer === undefined ? {} : { checkpointer }) }));
  return { root, file };
}

it("LGCKPT-1 accepts checkpointer.ttl for Python graphs and keeps the bridge executable", () => {
  const { root, file } = project({ ttl: { strategy: "delete", sweep_interval_minutes: 10, default_ttl: 60 } });
  const sources = readForeignSources(file);
  expect(sources.graphs).toEqual([{ id: "agent", language: "python", module: "./agent.py", export: "graph" }]);
  const imported = importedLangGraphBridge(root, sources.manifest.foreignSources);
  expect(imported?.selection?.id).toBe("agent");
  expect(imported).toMatchObject({ threadTtl: { ttlMinutes: 60, sweepMinutes: 10 } });
});

it("LGCKPT-2 a lone root langgraph.json carries the thread expiry to the project source", () => {
  const { root } = project({ ttl: { default_ttl: 30 } }, "py", { store: { ttl: { default_ttl: 5 } } });
  const source = discoverStudioProject(root);
  expect(source.source).toBe("fallback");
  expect(source.langgraphSelection?.id).toBe("agent");
  // sweep_interval_minutes defaults to the serve sweep's five minutes; strategy defaults to delete.
  expect(source).toMatchObject({ langgraphThreadTtl: { ttlMinutes: 30, sweepMinutes: 5 } });
});

it("LGCKPT-3 a Python project without checkpointer.ttl has no thread expiry", () => {
  const { root } = project();
  const source = discoverStudioProject(root);
  expect(source.langgraphSelection?.id).toBe("agent");
  expect(Object.hasOwn(source, "langgraphThreadTtl")).toBe(false);
});

it.each([
  {}, null, [], { ttl: null }, { ttl: [] }, { ttl: {} },
  { ttl: { default_ttl: 5 }, serde: {} }, { serde: {} }, { path: "./saver.py:saver" },
  { ttl: { strategy: "keep", default_ttl: 5 } }, { ttl: { strategy: null, default_ttl: 5 } },
  { ttl: { sweep_interval_minutes: 5 } }, { ttl: { default_ttl: 0 } }, { ttl: { default_ttl: -1 } },
  { ttl: { default_ttl: 1.5 } }, { ttl: { default_ttl: "5" } }, { ttl: { default_ttl: true } },
  { ttl: { default_ttl: 52_560_001 } }, { ttl: { default_ttl: 1e300 } },
  { ttl: { default_ttl: 5, sweep_interval_minutes: 0 } }, { ttl: { default_ttl: 5, sweep_interval_minutes: 2.5 } },
  { ttl: { default_ttl: 5, sweep_interval_minutes: 52_560_001 } },
  { ttl: { default_ttl: 5, refresh_on_read: true } }, { ttl: { default_ttl: 5, unknown: 1 } }
])("LGCKPT-4 refuses unsupported checkpointer settings by name: %j", (checkpointer) => {
  const { root, file } = project(checkpointer);
  expect(() => readForeignSources(file)).toThrow('langgraph.json sets "checkpointer"');
  expect(importedLangGraphBridge(root, [{ format: "langgraph", path: "./langgraph.json" }])).toBeUndefined();
});

it("LGCKPT-5 does not enable checkpointer.ttl for JavaScript entries", () => {
  const { file } = project({ ttl: { default_ttl: 5 } }, "js");
  expect(() => readForeignSources(file)).toThrow('langgraph.json sets "checkpointer"');
});

it("LGCKPT-6 accepts the 52,560,000-minute maximum for both values", () => {
  const { root, file } = project({ ttl: { default_ttl: 52_560_000, sweep_interval_minutes: 52_560_000 } });
  expect(importedLangGraphBridge(root, readForeignSources(file).manifest.foreignSources))
    .toMatchObject({ threadTtl: { ttlMinutes: 52_560_000, sweepMinutes: 52_560_000 } });
});

it("LGCKPT-7 integral JSON spellings (60.0, 1e2) are whole minutes, as the Python bridge also accepts", () => {
  const { root, file } = project();
  writeFileSync(file, '{"graphs": {"agent": "./agent.py:graph"}, "checkpointer": {"ttl": {"default_ttl": 60.0, "sweep_interval_minutes": 1e2}}}');
  expect(importedLangGraphBridge(root, readForeignSources(file).manifest.foreignSources))
    .toMatchObject({ threadTtl: { ttlMinutes: 60, sweepMinutes: 100 } });
});
