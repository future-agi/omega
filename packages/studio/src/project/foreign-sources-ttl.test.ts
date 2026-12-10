import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { importedLangGraphBridge, readForeignSources } from "./foreign-sources.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(store?: unknown, extension = "py") {
  const root = mkdtempSync(path.join(tmpdir(), "omega-ttl-config-"));
  roots.push(root);
  writeFileSync(path.join(root, `agent.${extension}`), "# metadata only; never imported");
  const file = path.join(root, "langgraph.json");
  writeFileSync(file, JSON.stringify({ graphs: { agent: `./agent.${extension}:graph` }, ...(store === undefined ? {} : { store }) }));
  return { root, file };
}
it("imports Python TTL metadata and keeps the selected bridge executable", () => {
  const { root, file } = project({ ttl: { default_ttl: 5, refresh_on_read: true } });
  const sources = readForeignSources(file);
  expect(sources.graphs).toEqual([{ id: "agent", language: "python", module: "./agent.py", export: "graph" }]);
  expect(importedLangGraphBridge(root, sources.manifest.foreignSources)?.selection.id).toBe("agent");
});
it("accepts default_ttl at the Python bridge maximum of 52,560,000 minutes", () => {
  const { root, file } = project({ ttl: { default_ttl: 52_560_000 } });
  const sources = readForeignSources(file);
  expect(sources.graphs).toEqual([{ id: "agent", language: "python", module: "./agent.py", export: "graph" }]);
  expect(importedLangGraphBridge(root, sources.manifest.foreignSources)?.selection.id).toBe("agent");
});
it("keeps the no-store Python bridge unchanged", () => {
  const { root, file } = project();
  expect(importedLangGraphBridge(root, readForeignSources(file).manifest.foreignSources)?.selection.id).toBe("agent");
});
it.each([
  { index: {} }, { ttl: {}, other: true }, { ttl: null }, { ttl: [] },
  { ttl: { default_ttl: -1 } }, { ttl: { default_ttl: 0 } },
  { ttl: { default_ttl: true } }, { ttl: { refresh_on_read: "yes" } },
  { ttl: { sweep_interval_minutes: 1 } },
  { ttl: { default_ttl: 52_560_001 } }, { ttl: { default_ttl: 1e300 } },
])("refuses unsupported store configuration %j", (store) => {
  const { root, file } = project(store);
  expect(() => readForeignSources(file)).toThrow();
  expect(importedLangGraphBridge(root, [{ format: "langgraph", path: "./langgraph.json" }])).toBeUndefined();
});
it("does not enable TTL for JavaScript entries", () => {
  const { file } = project({ ttl: { default_ttl: 5 } }, "js");
  expect(() => readForeignSources(file)).toThrow();
});
