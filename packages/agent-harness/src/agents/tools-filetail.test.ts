import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ToolRegistry, type JsonObject, type ToolExecutionContext } from "@omega/core";
import { createOmegaAgentTools } from "./tools.js";
import { createAgentWorkspace, WORKSPACE_FILE_BYTES } from "./workspace.js";

describe("OA-DEFAULTS-002 — default shell-free file tools", () => {
  it.each([
    ["default", undefined],
    ["maximum", 120_000],
    ["clamped", 5_000_000]
  ] as const)("reads the last field of a supported one-line JSON using %s windows", async (_label, maxChars) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-filetail-")));
    try {
      const marker = "synthetic-filetail-final-field";
      const source = JSON.stringify({ padding: "x".repeat(150_000), last: marker });
      expect(Buffer.byteLength(source)).toBeLessThan(WORKSPACE_FILE_BYTES);
      await writeFile(path.join(root, "long.json"), source);
      const bundle = createOmegaAgentTools({ maxTodoItems: 10, onTodo: () => undefined });
      const registry = new ToolRegistry({ validateInput: true });
      for (const tool of bundle.tools) registry.register(tool);
      expect(bundle.tools.some((tool) => /shell|terminal/u.test(tool.name))).toBe(false);
      const context: ToolExecutionContext = {
        runId: "filetail-run", traceId: "filetail-trace", sessionId: "filetail-session",
        agent: { id: "filetail-agent", name: "File tail fixture", instructions: "Read the last field.", model: "test" },
        sandbox: createAgentWorkspace(root, new AbortController().signal),
        remember: async (record) => ({ ...record, id: "unused", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }),
        learn: async () => undefined
      };
      // Establish the reported dead end: this valid file is too large for default search.
      const search = await registry.execute("workspace_search", { query: marker }, context);
      expect(search.ok).toBe(true);
      expect(search.content).toMatchObject({ results: [], skipped: 1 });
      const budget = Math.min(maxChars ?? 40_000, 120_000);
      const options: JsonObject = { path: "long.json", ...(maxChars !== undefined ? { maxChars } : {}) };
      let input = options;
      let complete = false;
      const fragments: string[] = [];
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const result = await registry.execute("file_read", input, context);
        expect(result.ok).toBe(true);
        const page = result.content as JsonObject;
        expect(typeof page.content).toBe("string");
        const text = page.content as string;
        expect(text.length).toBeLessThanOrEqual(budget);
        expect(page.startLine).toBe(1);
        expect(page.totalLines).toBe(1);
        fragments.push(text);
        if (!page.truncated) {
          expect(page.nextOffset).toBeUndefined();
          expect(page.nextCharOffset).toBeUndefined();
          complete = true;
          break;
        }
        // On BASE the very first prefix has no continuation; fail on that product defect,
        // before a follow-up call could fail schema validation for the new field.
        expect(page.nextOffset).toBe(1);
        expect(page.nextCharOffset).toBe(fragments.join("").length);
        expect(String(page.notice)).toContain("file_read");
        expect(String(page.notice)).not.toMatch(/shell|sed/u);
        input = { ...options, offset: page.nextOffset!, charOffset: page.nextCharOffset! };
      }
      expect(complete).toBe(true);
      expect(fragments.join("")).toBe(source);
      expect(JSON.parse(fragments.join("")).last).toBe(marker);
      const properties = registry.schemas(["file_read"])[0]!.inputSchema.properties as Record<string, JsonObject>;
      expect(properties.charOffset).toMatchObject({ type: "integer", minimum: 0 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
