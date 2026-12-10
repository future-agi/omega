import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import * as studio from "@omega/studio";
import { deployCommand } from "./deploy-command.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("imports the pinned LangGraph template unchanged as metadata", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-import-template-"));
  roots.push(root);
  const original = readFileSync(new URL("../../bridge-runtime-node/fixtures/langgraph-js/new-langgraphjs-project/langgraph.json", import.meta.url), "utf8");
  const input = path.join(root, "langgraph.json");
  writeFileSync(input, original);
  const output: string[] = [];
  const errors: string[] = [];
  const rc = await deployCommand(["import", input], { print: (line) => output.push(line), printError: (line) => errors.push(line), env: {} });
  expect(rc).toBe(0);
  expect(errors).toEqual([]);
  expect(readFileSync(input, "utf8")).toBe(original);
  const manifestPath = path.join(root, "omega.studio.json");
  expect(JSON.parse(readFileSync(manifestPath, "utf8"))).toEqual({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] });
  const read = (studio as unknown as { readForeignSources?: (file: string) => { graphs: readonly unknown[] } }).readForeignSources;
  expect(read).toBeTypeOf("function");
  expect(read!(manifestPath).graphs).toEqual([{ id: "agent", language: "node", module: "./src/agent/graph.ts", export: "graph" }]);
  expect(output.join("\n")).toContain("described only, not runnable until runtime support");
});
