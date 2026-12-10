import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EvalRunner, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, type AgentSpec } from "@omega/core";
import { liveMatrixSummary, probeLiveModelMatrix } from "@omega/core/testing";
import type { ModelProvider, ModelRequest } from "@omega/core";

/**
 * LIVE, end to end through the built `omega` binary: two REAL eval runs on every vendor this machine can reach are
 * written as eval-result files, and `omega release create --eval-result <file>` turns each into a release under a
 * policy that requires the eval gate. Omega
 * must: exit 0 and store a promotable release for the suite the real run passes, exit 1 and store a blocked release
 * whose eval gate failed for the suite no honest answer passes, and `omega release report --out` must write the
 * stored release's scorecard (promotable, and not, with the eval gate among the blockers). Two calls per vendor.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/cli exec vitest run src/release-cli.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[release-cli.live] ${liveMatrixSummary(matrix)}`);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));

/** Free tiers refuse a request asking for more output than they allow (as core's testing/cap-output.ts). */
const liveOutputCap = (vendor: string): number | undefined => (vendor === "openrouter" ? 256 : vendor === "groq" ? 1024 : undefined);
function capOutputTokens<T extends ModelProvider>(provider: T, limit: number): T {
  const capped = (request: ModelRequest): ModelRequest => ({ ...request, maxOutputTokens: Math.min(request.maxOutputTokens ?? limit, limit) });
  const wrapped = Object.create(provider) as T;
  Object.defineProperty(wrapped, "generate", { value: (request: ModelRequest) => provider.generate(capped(request)) });
  return wrapped;
}

function omega(cwd: string, args: string[]): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: cwd, OMEGA_PRODUCT_ROOT: "/nonexistent-noee" },
    encoding: "utf8",
    timeout: 120_000
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(`omega release on real eval output: ${vendor.title}`, () => {
    it("release create exits 0 with a promotable release for the passing run and 1 with a blocked one; report writes the scorecard", { timeout: 240_000 }, async () => {
      const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-live-"));
      try {
        const raw = vendor.createModel({ maxCalls: 2 });
        const cap = liveOutputCap(vendor.vendor);
        const model = cap === undefined ? raw : capOutputTokens(raw, cap);
        const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry(), trace: new InMemoryTraceSink(), maxTurns: 2 });
        const agent: AgentSpec = { id: "live-release-cli", name: "Live release", instructions: "Answer in one short sentence.", model: model.id, tools: [] };
        const runner = new EvalRunner({ runtime, agent });
        const seen = { kind: "trace.includes" as const, params: { kinds: ["model.requested", "model.responded"] } };
        const good = await runner.runSuite({ id: "release-cli-good", judges: [seen], cases: [{ id: "hello", input: "Say hello to the release manager." }] });
        const bad = await runner.runSuite({
          id: "release-cli-bad", judges: [seen, { kind: "output.contains", params: { text: "ZZZ-never-said-by-any-model-ZZZ" } }],
          cases: [{ id: "hello", input: "Say hello to the release manager." }]
        });
        expect(good.passed).toBe(true);
        expect(bad.passed).toBe(false);
        await writeFile(path.join(tmp, "good.eval.json"), JSON.stringify(good));
        await writeFile(path.join(tmp, "bad.eval.json"), JSON.stringify(bad));
        // The release is cut for the agent's declared surface; the real model's evidence is the eval file.
        await writeFile(path.join(tmp, "agent.json"), JSON.stringify({ ...agent, model: "echo" }));
        const store = path.join(tmp, "releases.json");

        // A policy that requires the eval gate (the built-in `development` preset only warns on a failed eval).
        const policy = JSON.stringify({ id: "evals-required", requireEvalPass: true });
        const created = (evalFile: string) => omega(tmp, ["release", "create", "--allow-unverified-evidence", "--spec", "agent.json", "--eval-result", evalFile, "--policy", policy, "--store", store, "--json"]);
        const ok = created("good.eval.json");
        expect(ok.code, ok.stderr.slice(0, 400)).toBe(0);
        const okRelease = (JSON.parse(ok.stdout) as { release: { id: string; status: string; gates: Array<{ id: string; status: string }> } }).release;
        expect(okRelease.status).not.toBe("blocked");
        expect(okRelease.gates.find((g) => g.id === "eval")?.status).toBe("passed");

        const blocked = created("bad.eval.json");
        expect(blocked.code, blocked.stderr.slice(0, 400)).toBe(1);
        const badRelease = (JSON.parse(blocked.stdout) as { release: { id: string; status: string; gates: Array<{ id: string; status: string }> } }).release;
        expect(badRelease.status).toBe("blocked");
        expect(badRelease.gates.find((g) => g.id === "eval")?.status).toBe("failed");

        // Both records are in the store, and the report reads the STORED record.
        const stored = JSON.parse(await readFile(store, "utf8")) as unknown;
        expect(JSON.stringify(stored)).toContain(okRelease.id);
        expect(JSON.stringify(stored)).toContain(badRelease.id);
        for (const [release, promotable] of [[okRelease, true], [badRelease, false]] as const) {
          const out = path.join(tmp, `${release.id}.scorecard.json`);
          const report = omega(tmp, ["release", "report", release.id, "--store", store, "--out", out, "--json"]);
          expect(report.code, report.stderr.slice(0, 400)).toBe(0);
          const written = JSON.parse(await readFile(out, "utf8")) as { release: { id: string }; scorecard: { releaseId: string; readiness: string; blockers: Array<{ gateId: string }> } };
          expect(written.release.id).toBe(release.id);
          const card = written.scorecard;
          expect(card.releaseId).toBe(release.id);
          if (promotable) expect(card.readiness).toBe("promotable");
          else {
            expect(card.readiness).not.toBe("promotable");
            expect(card.blockers.some((b) => b.gateId === "eval")).toBe(true);
          }
        }
        console.info(`[release-cli.live] ${vendor.vendor}: ${raw.calls} call(s), ${okRelease.status} / ${badRelease.status}`);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    });
  });
}
