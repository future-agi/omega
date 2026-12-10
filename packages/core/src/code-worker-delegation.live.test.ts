import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { runAgent } from "./framework.js";
import { LocalSandbox } from "./sandbox.js";
import { createShellSubagentProfile, createSubagentTools } from "./subagents.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * A real model delegates an edit to a code worker. The worker is a stand-in coding CLI (never a real
 * Codex or Claude binary): a Node program that reads "rename A to B in FILE" on stdin and edits the file
 * in its sandbox. The checks are Omega's: the model chose `subagent_spawn` with the registered profile,
 * the worker ran in the sandbox with no inherited secrets, and the file on disk changed exactly as asked.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai OPENAI_API_KEY=... \
 *     pnpm --filter @omega/core exec vitest run src/code-worker-delegation.live.test.ts
 *
 * At most 8 model calls per vendor.
 */

const CLI = [
  "const fs = require('node:fs');",
  "let task = '';",
  "process.stdin.on('data', (c) => (task += c));",
  "process.stdin.on('end', () => {",
  "  const m = /rename\\s+(\\w+)\\s+to\\s+(\\w+)\\s+in\\s+(\\S+)/.exec(task);",
  "  if (!m) { console.error('cannot do: ' + task.trim()); process.exit(2); }",
  "  const [, from, to, file] = m;",
  "  const source = fs.readFileSync(file, 'utf8');",
  "  fs.writeFileSync(file, source.split(from).join(to));",
  "  console.log('edited ' + file + ': ' + (source.split(from).length - 1) + ' replacement(s); secret visible: ' + (process.env.OPENAI_API_KEY ? 'yes' : 'no'));",
  "});"
].join("\n");

const roots: string[] = [];
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

// A 0.5b or 3b model cannot drive a tool turn; the default local model is the 7b the cli live test uses.
const matrix = await probeLiveModelMatrix({ requireOptIn: true, maxCalls: 8, models: { ollama: process.env.OMEGA_LIVE_STRONG_MODEL_OLLAMA ?? process.env.OMEGA_LIVE_MODEL_OLLAMA ?? "qwen2.5:7b" } });
console.info(`[code-worker-delegation.live] ${liveMatrixSummary(matrix)}`);

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(`delegating an edit to a code worker: ${vendor.title}`, () => {
    it("spawns the registered worker and the file changes as asked", { timeout: 240_000 }, async () => {
      const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-delegate-live-")));
      roots.push(root);
      const original = "export const formatPrice = (n) => `$${n}`;\nformatPrice(3);\n";
      writeFileSync(path.join(root, "price.js"), original);
      const coder = createShellSubagentProfile({
        id: "coder", name: "Coding agent", command: process.execPath, args: ["-e", CLI], timeoutMs: 30_000,
        description: "Edits files. Task format: rename <old> to <new> in <file>"
      });
      const provider = vendor.createModel({ maxCalls: 8 });
      // Spawning a worker needs approval. This approver allows only the registered coder profile.
      const asked: string[] = [];
      const approveTool = (request: { toolName?: string; name?: string; arguments?: Record<string, unknown> }) => {
        const name = request.toolName ?? request.name ?? "";
        asked.push(`${name}:${String(request.arguments?.profileId)}`);
        return name === "subagent_spawn" && request.arguments?.profileId === "coder"
          ? { approved: true }
          : { approved: false, reason: "only the coder profile may be spawned" };
      };
      const result = await runAgent(
        {
          name: "Lead",
          instructions: "You delegate code edits to the coder worker with subagent_spawn (profileId coder, the task as plain text). Do not edit files yourself. Report what the worker printed.",
          model: provider.id,
          tools: createSubagentTools({ profiles: [coder] })
        },
        "Have the coder worker rename formatPrice to formatAmount in price.js. The task text to send is exactly: rename formatPrice to formatAmount in price.js",
        { providers: [provider], sandboxFactory: () => new LocalSandbox({ mode: "local", root, inheritEnv: false }), maxTurns: 5, approveTool: approveTool as never }
      );
      const spawns = result.toolResults.filter((r) => r.name === "subagent_spawn");
      expect(asked.length).toBeGreaterThan(0);
      expect(spawns.length).toBeGreaterThan(0);
      expect(spawns.some((r) => r.ok)).toBe(true);
      const edited = readFileSync(path.join(root, "price.js"), "utf8");
      expect(edited).toBe(original.split("formatPrice").join("formatAmount"));
      expect(JSON.stringify(spawns.map((r) => r.content))).toContain("secret visible: no");
      expect(String(result.content)).toMatch(/formatAmount|price\.js|edited|renam/i);
      console.info(`[code-worker-delegation.live] ${vendor.vendor}: ${spawns.length} spawn(s)`);
    });
  });
}
