import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { workspaceSearchTool } from "./agent-runtime.js";
import { buildWorkspaceMap, searchWorkspaceInventory } from "./context-files.js";

function fixture(): { readonly root: string; readonly sandbox: LocalSandbox } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-workspace-index-"));
  mkdirSync(path.join(root, "src"), { recursive: true });
  mkdirSync(path.join(root, "node_modules", "ignored"), { recursive: true });
  writeFileSync(path.join(root, "src", "keep.ts"), "export function keep() {}\n");
  writeFileSync(path.join(root, "src", "remove.ts"), "export function remove() {}\n");
  writeFileSync(path.join(root, "node_modules", "ignored", "package.js"), "ignored()\n");
  return { root, sandbox: new LocalSandbox(root) };
}

describe("persistent workspace inventory", () => {
  it("shows a cold warming map, persists metadata, and updates changed and removed paths", async () => {
    const { root, sandbox } = fixture();
    try {
      const cold = await buildWorkspaceMap(sandbox, undefined, { waitForInventory: false });
      expect(cold.inventory?.status).toBe("warming");

      const ready = await buildWorkspaceMap(sandbox);
      expect(ready.inventory).toMatchObject({ status: "ready", source: "persistent" });
      expect(ready.entries).toContain("src/keep.ts");
      expect(ready.entries).not.toContain("node_modules/ignored/package.js");
      expect(readFileSync(path.join(root, ".omega", "workspace-index.json"), "utf8")).toContain(
        "omega-workspace-inventory/v1",
      );

      writeFileSync(path.join(root, "src", "keep.ts"), "export function changed() {}\n");
      rmSync(path.join(root, "src", "remove.ts"));
      const nextSandbox = new LocalSandbox(root);
      const warm = await buildWorkspaceMap(nextSandbox, undefined, { waitForInventory: false });
      expect(warm.inventory?.source).toBe("persistent");
      expect(warm.entries).toContain("src/remove.ts");
      const next = await buildWorkspaceMap(nextSandbox);
      expect(next.entries).toContain("src/keep.ts");
      expect(next.entries).not.toContain("src/remove.ts");
      expect(next.symbols.map((symbol) => symbol.name)).toContain("changed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rescans only changed files after loading a persisted inventory", async () => {
    const { root, sandbox } = fixture();
    try {
      await buildWorkspaceMap(sandbox);
      writeFileSync(path.join(root, "src", "keep.ts"), "export function changedAgain() {}\n");
      const changedSandbox = new LocalSandbox(root);
      const changedReads: string[] = [];
      const changedReadBytes = changedSandbox.readFileBytes.bind(changedSandbox);
      changedSandbox.readFileBytes = async (filePath, maxBytes) => {
        changedReads.push(filePath);
        return changedReadBytes(filePath, maxBytes);
      };
      await buildWorkspaceMap(changedSandbox);
      expect(changedReads).toEqual(["src/keep.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports bounded read-only workspace_search over the same inventory", async () => {
    const { root, sandbox } = fixture();
    try {
      await buildWorkspaceMap(sandbox);
      const result = await searchWorkspaceInventory(sandbox, "keep");
      expect(result.matches.map((entry) => entry.path)).toEqual(["src/keep.ts"]);
      expect(result.inventory.source).toBe("persistent");

      const toolResult = await workspaceSearchTool().execute({ query: "src", maxHits: 1 }, {
        sandbox,
      } as never);
      expect(toolResult).toMatchObject({ total: 3, truncated: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cancels a cold scan without writing a partial inventory and retries without refresh", async () => {
    const { root, sandbox } = fixture();
    try {
      const controller = new AbortController();
      controller.abort();
      const cancelled = await buildWorkspaceMap(sandbox, undefined, {
        waitForInventory: true,
        signal: controller.signal,
      });
      expect(cancelled.inventory?.status).toBe("ready");
      expect(cancelled.entries).toEqual([]);
      expect(() =>
        readFileSync(path.join(root, ".omega", "workspace-index.json"), "utf8"),
      ).toThrow();
      const repaired = await buildWorkspaceMap(sandbox);
      expect(repaired.entries).toContain("src/keep.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not read or overwrite a symlinked persisted index", async () => {
    const { root, sandbox } = fixture();
    const victim = path.join(root, "outside.txt");
    try {
      mkdirSync(path.join(root, ".omega"), { recursive: true });
      writeFileSync(victim, "keep me\n", "utf8");
      symlinkSync(victim, path.join(root, ".omega", "workspace-index.json"));
      const map = await buildWorkspaceMap(sandbox);
      expect(map.entries).toContain("src/keep.ts");
      expect(readFileSync(victim, "utf8")).toBe("keep me\n");
      expect(lstatSync(path.join(root, ".omega", "workspace-index.json")).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains persistent lexical impact sources for queried maps", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-workspace-impact-index-"));
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "definition.ts"), "export function alpha() {}\n", "utf8");
    writeFileSync(path.join(root, "src", "caller.ts"), "alpha();\n", "utf8");
    const sandbox = new LocalSandbox(root);
    try {
      await buildWorkspaceMap(sandbox);
      const map = await buildWorkspaceMap(sandbox, "alpha");
      expect(map.impact?.incoming.map((reference) => reference.path)).toEqual(["src/caller.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
