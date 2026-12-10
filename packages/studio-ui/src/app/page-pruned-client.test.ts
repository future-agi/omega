import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { INLINED_WORKSPACE_SUBCHUNKS, inlineWorkspaceSubchunks, PRUNED_CLIENT_METHODS, prunedClientMethods } from "../../build/page-plugins.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

type Hooks = { start?: () => void; load?: (args: { path: string }) => { contents: string } };

function hooks(srcDir: string): Hooks {
  const found: Hooks = {};
  prunedClientMethods(srcDir).setup({
    onStart: (run: () => void) => { found.start = run; },
    onLoad: (_options: unknown, run: (args: { path: string }) => { contents: string }) => { found.load = run; }
  } as never);
  return found;
}

describe("Studio page StudioClient methods", () => {
  it("cuts the listed methods from the page's copy of the client and keeps the rest", () => {
    const client = path.join(packageRoot, "node_modules", "@omega", "studio-protocol", "dist", "client", "client.js");
    const { contents } = hooks(path.join(packageRoot, "src")).load!({ path: client });
    for (const name of PRUNED_CLIENT_METHODS) expect(contents).not.toMatch(new RegExp(`^    (?:async )?${name}\\(`, "m"));
    expect(contents).toMatch(/^    getRun\(/m);
    expect(readFileSync(client, "utf8")).toMatch(/^    listPrompts\(/m);
  });

  it("fails the build when a page source reads a cut method, and passes for the page's own sources", () => {
    expect(() => hooks(path.join(packageRoot, "src")).start!()).not.toThrow();
    const dir = mkdtempSync(path.join(tmpdir(), "studio-pruned-"));
    try {
      mkdirSync(path.join(dir, "src"));
      writeFileSync(path.join(dir, "src", "uses.ts"), "export const read = (client: { getRunStats(): unknown }) => client.getRunStats();\n");
      expect(() => hooks(path.join(dir, "src")).start!()).toThrow(/PRUNED_CLIENT_METHODS/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Studio page inlined workspace subchunks", () => {
  it("rewrites every listed acyclic workspace dynamic import into a static namespace import", () => {
    let onLoad: ((args: { path: string }) => { contents: string; loader: string } | undefined) | undefined;
    inlineWorkspaceSubchunks(packageRoot).setup({
      onLoad: (_options: unknown, run: (args: { path: string }) => { contents: string; loader: string } | undefined) => { onLoad = run; }
    } as never);
    expect(onLoad).toBeDefined();
    for (const [rel, specs] of Object.entries(INLINED_WORKSPACE_SUBCHUNKS)) {
      const result = onLoad!({ path: path.join(packageRoot, rel) });
      expect(result, rel).toBeDefined();
      for (const spec of specs) {
        expect(result!.contents, `${rel} -> ${spec}`).toContain(`from ${JSON.stringify(spec)};`);
        expect(result!.contents, `${rel} -> ${spec}`).not.toContain(`import(${JSON.stringify(spec)})`);
      }
    }
    expect(onLoad!({ path: path.join(packageRoot, "src/app/main.tsx") })).toBeUndefined();
  });
});
