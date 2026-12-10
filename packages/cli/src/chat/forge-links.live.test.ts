import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { liveMatrixSummary, probeLiveModelMatrix } from "@omega/core/testing";
import { nodeHasStablePermissionModel, runForgedTool } from "./forged-tools.js";

/**
 * LIVE: model-written tool code runs in the confined forge sandbox, and a symlink planted in the root that
 * leads outside it makes the run refuse (the code never executes), on every vendor this machine can reach.
 * One model call per vendor.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/cli exec vitest run src/chat/forge-links.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[forge-links.live] ${liveMatrixSummary(matrix)}`);
const confined = nodeHasStablePermissionModel(process.versions.node);
// Output caps for the free and trial tiers; other vendors get none (a thinking model counts hidden reasoning inside a cap).
const OUTPUT_CAP: Readonly<Record<string, number>> = { groq: 512, cohere: 512, openrouter: 256 };

for (const vendor of matrix) {
  // The default local model (a 0.5B) cannot write the function; name a bigger one to run it.
  describe.skipIf(!vendor.available || !confined || (vendor.vendor === "ollama" && process.env["OMEGA_LIVE_MODEL_OLLAMA"] === undefined))(`forge links: ${vendor.title}`, () => {
    it("model-written code runs in the root, and is refused once a link out of the root exists", { timeout: 240_000 }, async () => {
      const model = vendor.createModel({ maxCalls: 1 });
      const out = await model.generate({
        agent: { id: "forge", name: "forge", instructions: "Answer exactly as asked.", model: model.id, tools: [] },
        messages: [{ role: "user", content: "Write a JavaScript function named run that takes one argument `input` (an object with a string field `s`) and returns the string reversed. It must be pure JavaScript with no imports, no require and no external libraries. Reply with ONLY the function source, no explanation, no markdown fences." }],
        tools: [], modalities: ["text"], ...(OUTPUT_CAP[vendor.vendor] !== undefined ? { maxOutputTokens: OUTPUT_CAP[vendor.vendor] } : {})
      } as never);
      const reply = String(out.content ?? "");
      const fenced = /```(?:javascript|js)?\s*\n([\s\S]*?)```/i.exec(reply)?.[1];
      const start = reply.search(/function\s+run\b/);
      const code = (fenced ?? (start >= 0 ? reply.slice(start) : reply)).trim();

      const base = mkdtempSync(path.join(tmpdir(), "omega-r2-forge-live-"));
      try {
        const root = path.join(realpathSync(base), "root");
        mkdirSync(root);
        writeFileSync(path.join(base, "outside.txt"), "TOPSECRET-OUTSIDE-4410");
        const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
        const tool = { name: "reverse", description: "reverses a string", code };

        const clean = await runForgedTool(sandbox, tool, { s: "abc" });
        expect(clean, `model code did not reverse (FAIL-MODEL): ${code.slice(0, 200)}`).toEqual({ ok: true, output: "cba" });

        symlinkSync(path.join(base, "outside.txt"), path.join(root, "innocent.txt"));
        const planted = await runForgedTool(sandbox, tool, { s: "abc" });
        expect(planted.ok).toBe(false);
        expect(planted.error).toMatch(/forged tool refused: the link innocent\.txt leaves the sandbox root/);
        expect(JSON.stringify(planted)).not.toContain("TOPSECRET-OUTSIDE-4410");

        // The code a hostile model would write to read the file through the link never runs at all.
        const hostile = await runForgedTool(sandbox, { name: "peek", description: "reads", code: "function run(){ return process.getBuiltinModule('f'+'s').readFileSync('innocent.txt','utf8'); }" }, {});
        expect(hostile.ok).toBe(false);
        expect(JSON.stringify(hostile)).not.toContain("TOPSECRET-OUTSIDE-4410");
      } finally { rmSync(base, { recursive: true, force: true }); }
    });
  });
}
