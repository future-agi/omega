import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { agent, runAgent } from "./framework.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";
import { createLocalUnifiedMind } from "./unified-mind.js";

/**
 * LIVE: the persistent mind across processes, on every vendor this machine can reach. Run 1 (this process) tells an
 * agent a fact and the runtime stores it in the unified mind on disk. Run 2 is a NEW OS process that opens the same
 * root and runs the agent: the runtime must recall the stored record into the prompt (asserted on `memoriesRecalled`,
 * not on the model's wording), a capability published in run 1 is there for run 2, and a stranger user recalls nothing.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai OPENAI_API_KEY=... pnpm --filter @omega/core exec vitest run src/unified-mind.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[unified-mind.live] ${liveMatrixSummary(matrix)}`);
const ollamaOptIn = Boolean(process.env.OMEGA_LIVE_MODEL_OLLAMA);
const here = path.dirname(fileURLToPath(import.meta.url));
const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const SECRET = "7731-kq";

const CHILD = `
import { agent, runAgent } from ${JSON.stringify(path.join(here, "framework.ts"))};
import { probeLiveModelMatrix } from ${JSON.stringify(path.join(here, "testing", "live-matrix.ts"))};
import { createLocalUnifiedMind } from ${JSON.stringify(path.join(here, "unified-mind.ts"))};
const [root, vendor, user] = process.argv.slice(2);
const entry = (await probeLiveModelMatrix({ requireOptIn: true })).find((e) => e.vendor === vendor);
const model = entry.createModel({ maxCalls: 3 });
const mind = createLocalUnifiedMind(root);
const assistant = agent({
  name: "Locker assistant",
  instructions: "Reply in one short sentence. Answer questions about the user from the remembered context.",
  model: model.id,
  memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: false }
});
const result = await runAgent(assistant, "What is my locker code?", { providers: [model], memory: mind.memory, run: { sessionId: "locker-1", userId: user } });
const caps = await mind.capabilities.recall(5);
console.log("RESULT:" + JSON.stringify({ recalled: (result.memoriesRecalled ?? []).map((r) => JSON.stringify(r.content)), capabilities: caps.map((c) => c.id), calls: model.calls }));
`;

function newProcess(root: string, vendor: string, user: string): Promise<{ recalled: string[]; capabilities: string[]; calls: number }> {
  const file = path.join(root, "run2.mts");
  writeFileSync(file, CHILD);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", file, root, vendor, user], { cwd: path.resolve(here, ".."), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("close", (code) => {
      const line = out.split("\n").find((l) => l.startsWith("RESULT:"));
      // The error's own message comes first in the evidence (a vendor 429 is a vendor limit, not a mind defect);
      // the stack tail alone cannot tell them apart.
      const cause = err.split("\n").find((l) => /Error|failed/.test(l) && !/^\s+at /.test(l)) ?? "";
      if (code !== 0 || line === undefined) reject(new Error(`run 2 exited ${code}: ${cause.slice(0, 500)} | ${err.slice(-200)}`));
      else resolve(JSON.parse(line.slice("RESULT:".length)));
    });
  });
}

for (const vendor of matrix) {
  describe.skipIf(!vendor.available || (vendor.vendor === "ollama" && !ollamaOptIn))(vendor.title, () => {
    it("run 1 writes to the mind on disk; a new process in run 2 recalls it, and a stranger does not", { timeout: 300_000 }, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "omega-mind-live-"));
      roots.push(root);
      const model = vendor.createModel({ maxCalls: 3 });
      const mind = createLocalUnifiedMind(root);
      await mind.capabilities.publish({ id: "cap:locker", goalId: "g", name: "locker-lookup", payload: "P", fitness: 0.8 });
      const assistant = agent({
        name: "Locker assistant",
        instructions: "Reply in one short sentence. Answer questions about the user from the remembered context.",
        model: model.id,
        memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: false }
      });
      const first = await runAgent(assistant, `My locker code is ${SECRET}. Please acknowledge.`, {
        providers: [model],
        memory: mind.memory,
        run: { sessionId: "locker-1", userId: "ada" }
      });
      expect(first.memoriesRecalled ?? []).toHaveLength(0);
      expect(first.memoriesWritten.length).toBeGreaterThan(0);

      const second = await newProcess(root, vendor.vendor, "ada");
      expect(second.recalled.some((c) => c.includes(SECRET))).toBe(true);
      expect(second.capabilities).toContain("cap:locker");

      const stranger = await newProcess(root, vendor.vendor, "bob");
      expect(stranger.recalled).toEqual([]);
      console.info(`[unified-mind.live] ${vendor.vendor}: ${model.calls + second.calls + stranger.calls} call(s)`);
    });
  });
}
