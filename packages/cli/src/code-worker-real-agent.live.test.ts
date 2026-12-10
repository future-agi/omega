import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest"; import { CODE_WORKER_SCENARIO_NAMES, codeWorkerScenario } from "./code-worker-multifile-scenarios.js";
import {
  LocalSandbox,
  createLocalMergeBackEnvironment,
  createServiceAccountTokenSource,
  createShellSubagentProfile,
  createSubagentTools,
  mergeBackForgedCode,
  runAgent
} from "@omega/core";
import { liveMatrixSummary, probeLiveModelMatrix } from "@omega/core/testing";
import type { ModelProvider, ModelRequest } from "@omega/core";

/**
 * LIVE: the registered code worker is a REAL coding agent, Omega's own `omega code-worker chat` (the built
 * binary, never a Codex or Claude binary), on the same vendor as the lead. The lead's model chooses
 * `subagent_spawn`; the worker edits a copy of the repo in an isolated workspace with its own model and tools;
 * the edit is merged back into the canonical tree only through `mergeBackForgedCode`, after its verify command
 * passed. Asserted: the edit lands in the worker's workspace, the canonical file is untouched until merge-back
 * and changed as asked after it, and a merge-back whose verify fails changes nothing. The worker runs at most
 * 6 turns, with only the env its profile gives it (its own vendor key).
 * The worker's own adversarial verifier is off (`--no-adversarial-verify`): that skeptic is row 19, and here the
 * merge-back verify command is the gate.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/cli exec vitest run src/code-worker-real-agent.live.test.ts
 */
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const OLLAMA_MODEL = process.env.OMEGA_LIVE_STRONG_MODEL_OLLAMA ?? "qwen2.5:7b";
const matrix = await probeLiveModelMatrix({ requireOptIn: true, maxCalls: 6, models: { ollama: OLLAMA_MODEL } });
console.info(`[code-worker-real-agent.live] ${liveMatrixSummary(matrix)}`);
const roots: string[] = [];
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

/** Free tiers refuse a request asking for more output than they allow (as core's testing/cap-output.ts). */
// OMEGA_LIVE_OUTPUT_CAP overrides it: Groq's qwen/qwen3.8-27b refuses any request asking for more than 1000 output tokens a minute.
const liveOutputCap = (vendor: string): number | undefined =>
  Number(process.env.OMEGA_LIVE_OUTPUT_CAP) > 0 ? Number(process.env.OMEGA_LIVE_OUTPUT_CAP) : vendor === "openrouter" ? 256 : vendor === "groq" ? 1024 : undefined;
function capOutputTokens<T extends ModelProvider>(provider: T, limit: number): T {
  const capped = (request: ModelRequest): ModelRequest => ({ ...request, maxOutputTokens: Math.min(request.maxOutputTokens ?? limit, limit) });
  const wrapped = Object.create(provider) as T;
  Object.defineProperty(wrapped, "generate", { value: (request: ModelRequest) => provider.generate(capped(request)) });
  return wrapped;
}

interface WorkerRoute { readonly args: readonly string[]; readonly env: Record<string, string>; readonly prepare?: (dir: string) => Promise<void> }

/** How `omega code-worker chat` reaches each vendor: its OpenAI-compatible route, Anthropic's, or Vertex with a token file. */
function workerRoute(vendor: string, model: string): WorkerRoute | undefined {
  const env = process.env;
  // The matrix names a model as a spec (`openai:gpt-4o-mini`, `ollama/qwen2.5:7b`); the worker takes the bare id.
  const bare = model.replace(/^ollama\//, "").replace(/^[a-z-]+:/, "");
  const compat = (baseUrl: string, keyEnv: string | undefined): WorkerRoute => ({
    args: ["--base-url", baseUrl, "--model", bare, ...(keyEnv !== undefined ? ["--api-key-env", keyEnv] : ["--allow-missing-api-key"])],
    env: keyEnv !== undefined && env[keyEnv] !== undefined ? { [keyEnv]: env[keyEnv]! } : {}
  });
  switch (vendor) {
    case "openai": return compat("https://api.openai.com/v1", "OPENAI_API_KEY");
    case "anthropic": return { args: ["--provider", "anthropic", "--model", bare], env: { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY ?? "" } };
    case "google": return compat("https://generativelanguage.googleapis.com/v1beta/openai", "GEMINI_API_KEY");
    case "openrouter": return compat("https://openrouter.ai/api/v1", "OPENROUTER_API_KEY");
    case "groq": return compat("https://api.groq.com/openai/v1", "GROQ_API_KEY");
    case "xai": return compat("https://api.x.ai/v1", "XAI_API_KEY");
    case "together": return compat("https://api.together.xyz/v1", "TOGETHER_API_KEY");
    case "fireworks": return compat("https://api.fireworks.ai/inference/v1", "FIREWORKS_API_KEY");
    case "ollama": return compat(`${(env.OMEGA_TEST_OLLAMA_URL ?? "http://127.0.0.1:11434").replace(/\/$/, "")}/v1`, undefined);
    case "vertex": {
      const creds = env.OMEGA_VERTEX_CREDS;
      if (creds === undefined) return undefined;
      const sa = JSON.parse(readFileSync(creds, "utf8")) as { client_email: string; private_key: string; project_id: string; token_uri?: string };
      const project = env.OMEGA_VERTEX_PROJECT || sa.project_id;
      return {
        args: ["--base-url", `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/endpoints/openapi`, "--model", `google/${bare}`, "--token-file", "vertex.token", "--allow-missing-api-key"],
        env: {},
        // A minted access token the worker re-reads on every request; it lives in the worker's own scratch dir.
        prepare: async (dir) => writeFileSync(path.join(dir, "vertex.token"), await createServiceAccountTokenSource({ client_email: sa.client_email, private_key: sa.private_key, ...(sa.token_uri ? { token_uri: sa.token_uri } : {}) })(), { mode: 0o600 })
      };
    }
    default: return undefined; // Bedrock: omega code-worker has no Converse route.
  }
}

for (const vendor of matrix) {
  const route = vendor.available ? workerRoute(vendor.vendor, vendor.model) : undefined;
  describe.skipIf(route === undefined)(`a real coding agent as the code worker: ${vendor.title}`, () => {
    it("the lead spawns omega code-worker, the edit lands in its workspace, and only a verified merge-back reaches the canonical tree", { timeout: 420_000 }, async () => {
      const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-real-worker-live-")));
      roots.push(base);
      const canonical = path.join(base, "repo");
      const workspace = path.join(base, "workspace");
      const original = "const formatPrice = (n) => `$${n}`;\nconsole.log(formatPrice(3));\nmodule.exports = { formatPrice };\n";
      for (const dir of [canonical, workspace]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, "price.js"), original);
      }
      await route!.prepare?.(workspace);
      const cap = liveOutputCap(vendor.vendor);
      const coder = createShellSubagentProfile({
        id: "coder", name: "Coding agent", command: process.execPath, timeoutMs: 300_000,
        args: [CLI, "code-worker", "chat", "--stdin", "--sandbox-root", workspace, "--no-adversarial-verify", "--max-turns", "6", "--max-tokens", String(cap ?? 2048), ...route!.args],
        env: { PATH: process.env.PATH ?? "", HOME: workspace, OMEGA_PRODUCT_ROOT: "/nonexistent-noee", ...route!.env },
        description: "A coding agent that edits files in its workspace. Send the edit request as plain text."
      });
      const raw = vendor.createModel({ maxCalls: 6 });
      const lead = cap === undefined ? raw : capOutputTokens(raw, cap);
      {
        const result = await runAgent(
          { name: "Lead", model: lead.id, tools: createSubagentTools({ profiles: [coder] }),
            instructions: "You delegate code edits to the coder worker with subagent_spawn (profileId coder, the task as plain text). Never edit files yourself. Report what the worker did." },
          "Have the coder worker do this: in price.js, rename the function formatPrice to formatAmount everywhere (all three places) and change nothing else. Send that request as the task.",
          { providers: [lead], sandboxFactory: () => new LocalSandbox({ mode: "local", root: workspace, inheritEnv: false }), maxTurns: 4,
            approveTool: ((r: { toolName?: string; name?: string; arguments?: Record<string, unknown> }) => ({ approved: (r.toolName ?? r.name) === "subagent_spawn" && r.arguments?.profileId === "coder" })) as never }
        );
        const spawns = result.toolResults.filter((r) => r.name === "subagent_spawn");
        expect(spawns.length, `the lead never spawned the worker: ${String(result.content).slice(0, 200)}`).toBeGreaterThan(0);
        const edited = readFileSync(path.join(workspace, "price.js"), "utf8");
        // The edit as asked: no formatPrice left, formatAmount in all three places, and the program still prints $3.
        const ran = spawnSync(process.execPath, [path.join(workspace, "price.js")], { encoding: "utf8" });
        expect({ formatPrice: edited.includes("formatPrice"), formatAmount: edited.split("formatAmount").length - 1, printed: ran.stdout.trim() }, `worker output: ${JSON.stringify(spawns.map((s) => { const c = s.content as { stdout?: string; stderr?: string; exitCode?: number }; return [c.exitCode, c.stderr?.slice(-600), c.stdout?.slice(-300)]; }))}`).toEqual({ formatPrice: false, formatAmount: 3, printed: "$3" });
        // Isolation: the worker edited its workspace; the canonical tree is untouched until merge-back.
        expect(readFileSync(path.join(canonical, "price.js"), "utf8")).toBe(original);

        const env = createLocalMergeBackEnvironment({ canonicalRoot: canonical, tmpRoot: path.join(base, "mergeback"), runTimeoutMs: 30_000 });
        const artifact = (verifyCommand: string) => ({ id: `edit-${vendor.vendor}`, sourceTeamId: "coder", goalId: "rename", files: [{ path: "price.js", content: edited }], verifyCommand });
        const refused = await mergeBackForgedCode(artifact(`"${process.execPath}" price.js | grep -q '^NEVER$'`), env);
        expect(refused.merged).toBe(false);
        expect(readFileSync(path.join(canonical, "price.js"), "utf8")).toBe(original);
        const merged = await mergeBackForgedCode(artifact(`"${process.execPath}" price.js | grep -qx '[$]3' && ! grep -q formatPrice price.js`), env);
        expect(merged.merged, merged.reason).toBe(true);
        expect(readFileSync(path.join(canonical, "price.js"), "utf8")).toBe(edited);
        console.info(`[code-worker-real-agent.live] ${vendor.vendor}: ${spawns.length} spawn(s), lead ${raw.calls} call(s), merged ${merged.filesWritten.join(",")}`);
      }
    });
  });
}

/**
 * The same multi-file scenarios as the scripted-reply CI tests (`code-worker-multifile-fixtures.test.ts`), run with a
 * live model: the worker gets the task as plain text in a fresh workspace, and each scenario's `verify` (which the CI
 * tests hold to their own assertions) checks the files.
 * Each vendor's pass rate is printed at the end ("[code-worker-multifile.live] vendor: 3/4 ...").
 */
const passRates = new Map<string, { passed: string[]; failed: string[] }>();
afterAll(() => { for (const [vendor, rate] of passRates) console.info(`[code-worker-multifile.live] ${vendor}: ${rate.passed.length}/${rate.passed.length + rate.failed.length} scenarios passed${rate.failed.length > 0 ? `; failed: ${rate.failed.join(", ")}` : ""}`); });
for (const vendor of matrix) {
  const route = vendor.available ? workerRoute(vendor.vendor, vendor.model) : undefined;
  describe.skipIf(route === undefined)(`multi-file scenarios with a real coding agent: ${vendor.title}`, () => {
    for (const name of CODE_WORKER_SCENARIO_NAMES) {
      it(`scenario ${name}`, { timeout: 420_000 }, async () => {
        const base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-multifile-live-")));
        roots.push(base);
        const scenario = codeWorkerScenario(name, base);
        const workspace = path.join(base, "workspace");
        for (const [file, content] of Object.entries(scenario.files)) {
          mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
          writeFileSync(path.join(workspace, file), content);
        }
        await route!.prepare?.(workspace);
        const cap = liveOutputCap(vendor.vendor);
        const ran = spawnSync(process.execPath, [CLI, "code-worker", "chat", "--stdin", "--sandbox-root", workspace, "--no-adversarial-verify", "--max-turns", "10", "--max-tokens", String(cap ?? 2048), ...route!.args], {
          input: scenario.task, encoding: "utf8", timeout: 400_000,
          env: { PATH: process.env.PATH ?? "", HOME: workspace, OMEGA_PRODUCT_ROOT: "/nonexistent-noee", ...route!.env }
        });
        const passed = scenario.verify(workspace);
        const rate = passRates.get(vendor.vendor) ?? { passed: [], failed: [] };
        (passed ? rate.passed : rate.failed).push(name);
        passRates.set(vendor.vendor, rate);
        expect(passed, `worker exit ${String(ran.status)}: ${(ran.stderr ?? "").slice(-400)}`).toBe(true);
      });
    }
  });
}
