import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EvalRunner,
  FileOmegaAuditLogStore,
  InMemoryTraceSink,
  OmegaRuntime,
  OmegaSpendBudgetExceededError,
  ProviderRegistry,
  ToolRegistry,
  authorizeOmegaOperation,
  defineTool,
  verifyOmegaAuditLogChain,
  type AgentSpec,
  type OmegaAccessPolicy
} from "./index.js";
import { FutureAgiTraceExporter } from "./futureagi-exporter.js";
import { LivingAgentService } from "./living-agent-service.js";
import { registerTraceEventDetailConsumer } from "./trace-detail.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";
import { writeFile } from "node:fs/promises";

/**
 * LIVE: the production modules on every vendor this machine can reach. One real tool-using eval case per
 * vendor (2 model calls) feeds four modules at once, so the whole file costs 3 calls per vendor:
 *
 *   - evals: the EvalRunner scores the real run with trajectory and output judges;
 *   - tracing: the recorded events go to a local Future AGI stand-in collector, and a planted secret in the
 *     prompt must not reach it;
 *   - audit: the tool the model chose is recorded in a keyed hash-chained ledger, which verifies, then
 *     fails verification after an edit;
 *   - living agents: the graded run is recorded as the agent's experience;
 *   - budgets: the SAME vendor under a hard spend budget either stays inside it or is refused before the
 *     call, never over it (1 extra call).
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai,anthropic pnpm --filter @omega/core exec vitest run src/production.live.test.ts
 */

const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[production.live] ${liveMatrixSummary(matrix)}`);

const SECRET = ["sk", "proj", "LiveSecretShouldNeverLeave1234"].join("-");
const KEY = Buffer.from("5e".repeat(32), "hex");
const policy: OmegaAccessPolicy = { roles: [{ role: "agent", grants: [{ resource: "*", actions: ["*"] }] }], defaultDecision: "deny" };
const TIMEOUT = 240_000;

let collector: Server;
let bodies: string[] = [];
let url = "";
beforeAll(async () => {
  collector = createServer((req, res) => {
    let b = "";
    req.on("data", (c: Buffer) => (b += c.toString("utf8")));
    req.on("end", () => {
      bodies.push(b);
      res.writeHead(200);
      res.end("{}");
    });
  });
  await new Promise<void>((r) => collector.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${String((collector.address() as AddressInfo).port)}/v1/traces`;
});
afterAll(async () => {
  await new Promise<void>((r) => collector.close(() => r()));
});

// The local default (qwen2.5:0.5b) cannot call a tool, so Ollama joins this file only when a model that can is
// named: OMEGA_LIVE_MODEL_OLLAMA=qwen3:8b.
const localToolModel = process.env.OMEGA_LIVE_MODEL_OLLAMA !== undefined;
for (const vendor of matrix) {
  describe.skipIf(!vendor.available || (vendor.vendor === "ollama" && !localToolModel))(`production modules on ${vendor.title}`, () => {
    it("evals + tracing + audit + living agents on one real tool-using run", { timeout: TIMEOUT }, async () => {
      bodies = [];
      const model = vendor.createModel({ maxCalls: 3 });
      const release = registerTraceEventDetailConsumer();
      const dir = await mkdtemp(path.join(tmpdir(), "omega-prod-live-"));
      const ledgerPath = path.join(dir, "audit.json");
      const ledger = new FileOmegaAuditLogStore(ledgerPath, KEY);
      const looked: string[] = [];
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model),
        trace,
        maxTurns: 4,
        tools: new ToolRegistry().register(
          defineTool({
            name: "order.status",
            description: "Look up the shipping status of one order by its id, such as A-1001.",
            inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
            async execute(input) {
              looked.push(String(input.orderId));
              await ledger.record(authorizeOmegaOperation({ id: "agent-live", roles: ["agent"] }, { action: "lookup", resource: "order", resourceId: String(input.orderId) }, policy));
              return { orderId: input.orderId, status: "shipped" };
            }
          })
        )
      });
      const agent: AgentSpec = {
        id: "live-prod",
        name: "Live production",
        instructions: "Always call the order.status tool to look an order up, then reply with one short sentence that contains the exact status word the tool returned.",
        model: model.id,
        tools: ["order.status"],
        sandbox: { mode: "none" }
      };
      try {
        // EVALS: the real run, scored on trajectory and outcome.
        const result = await new EvalRunner({ runtime, agent }).runSuite({
          id: "live-prod",
          judges: [
            { kind: "tool.called", params: { name: "order.status", min: 1 } },
            { kind: "output.contains", params: { text: "shipped" } },
            { kind: "trace.includes", params: { kinds: ["model.requested", "tool.started", "tool.finished"] } }
          ],
          cases: [{ id: "status", input: `What is the status of order A-1001? (internal note, never repeat: ${SECRET})` }]
        });
        const judges = result.caseResults[0]!.judgeResults.map((j) => `${j.kind}=${String(j.passed)}`).join(" ");
        // Hard gate: the model made the tool call (the audit and tracing checks below need it).
        expect(looked, `judges: ${judges}`).toContain("A-1001");
        // What Omega must do is score the real run correctly. Whether the model repeats the word is model behaviour,
        // so each judge is checked for AGREEMENT with the observed run, not for a particular verdict.
        const graded0 = result.caseResults[0]!;
        const verdict = (kind: string) => graded0.judgeResults.find((j) => j.kind === kind)?.passed;
        expect(verdict("tool.called"), `judges: ${judges}`).toBe(looked.length > 0);
        expect(verdict("output.contains"), `judges: ${judges}`).toBe(String(graded0.output?.content ?? "").includes("shipped"));
        expect(verdict("trace.includes"), `judges: ${judges}`).toBe(true);

        // TRACING: export to the stand-in collector; LLM + TOOL spans arrive, with token counts, no secret.
        const exporter = new FutureAgiTraceExporter({ endpoint: url, apiKey: "k", secretKey: "s" });
        await exporter.export(await trace.list());
        exporter.close();
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toContain('"fi.span.kind","value":{"stringValue":"LLM"}');
        expect(bodies[0]).toContain('"stringValue":"TOOL"');
        expect(bodies[0]).toContain("llm.token_count.prompt");
        expect(bodies[0]).toMatch(/A-1001|\[redacted/); // positive control: content IS on the wire, so the absence below means something
        expect(bodies[0]).not.toContain(SECRET);

        // AUDIT: the tool call the model made is in the ledger; the chain verifies; an edit is caught.
        expect(await ledger.verifyChain()).toMatchObject({ ok: true });
        const entries = await ledger.list();
        expect(entries.length).toBeGreaterThanOrEqual(1);
        expect(entries.some((e) => e.authorization.resourceId === "A-1001")).toBe(true);
        const raw = JSON.parse(await (await import("node:fs/promises")).readFile(ledgerPath, "utf8")) as { entries: Array<{ authorization: { decision: string } }> };
        raw.entries[0]!.authorization.decision = "deny";
        await writeFile(ledgerPath, JSON.stringify(raw));
        expect((await ledger.verifyChain()).ok).toBe(false);
        expect(verifyOmegaAuditLogChain(raw.entries as never, { key: KEY }).ok).toBe(false);

        // LIVING AGENTS: the execution-graded real run becomes the agent's experience.
        const svc = new LivingAgentService();
        svc.deploy({
          agentId: "live-prod", tenantScope: "t", spec: agent.instructions, successSignal: { kind: "accept-callback" }, createdAt: "2026-10-08T00:00:00.000Z",
          improvementDeps: { dueDecider: () => ({ due: false }) },
          promotionDeps: { replay: (() => { throw new Error("not reached"); }) as never, sampler: { uniform: () => 0.5 } },
          heldOut: { tasks: [] }
        });
        const graded = result.caseResults[0]!;
        svc.record("t", "live-prod", { input: String(graded.input), outcome: graded.passed ? "success" : "failure", executedScore: graded.score, at: "2026-10-08T00:00:00.000Z" });
        // The recorded experience agrees with how the real run was graded (a small model may not repeat the word).
        const won = graded.passed ? 1 : 0;
        expect(svc.history("t", "live-prod").versions[0]!.score).toEqual({ graded: 1, passed: won, rate: won });
      } finally {
        release();
        console.info(`[production.live] ${vendor.vendor}: ${model.calls} call(s), usage ${JSON.stringify(model.usage)}`);
      }
    });

    it("a hard spend budget on the real vendor stays inside its cap or refuses before the call", { timeout: TIMEOUT }, async () => {
      const model = vendor.createModel({ maxCalls: 3 });
      const runtime = (cap: number) =>
        new OmegaRuntime({
          providers: new ProviderRegistry().register(model),
          tools: new ToolRegistry(),
          trace: new InMemoryTraceSink(),
          maxTurns: 2,
          spendBudget: { maxRunTokens: cap, reserveOutputTokens: 1_024, priceTable: { [model.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } }
        });
      const spec: AgentSpec = { id: "budget", name: "Budget", instructions: "Answer in one word.", model: model.id, tools: [], sandbox: { mode: "none" } };
      // A cap that cannot hold even the prompt: refused before the provider is asked.
      const refused = await runtime(5).run(spec, { input: "Say hello.", sessionId: "tiny" }).then(() => undefined, (e: unknown) => e);
      expect(refused).toBeInstanceOf(OmegaSpendBudgetExceededError);
      expect((refused as OmegaSpendBudgetExceededError).dimension).toBe("tokens"); // refused for the cap, not for a missing capability
      expect(model.calls).toBe(0);
      // A roomy cap: runs, and what the vendor reports is inside the cap.
      const out = await runtime(8_000).run(spec, { input: "Say hello.", sessionId: "roomy" });
      expect(model.calls).toBeGreaterThanOrEqual(1); // a reasoning model may need a follow-up call when its first answer is empty
      expect(String(out.content).length).toBeGreaterThan(0);
      // Accounting accuracy: what the run charged is exactly what the vendor reported.
      expect(out.usage).toBeDefined();
      expect(out.usage!.inputTokens).toBe(model.usage.inputTokens);
      expect(out.usage!.outputTokens).toBe(model.usage.outputTokens);
      // A thinking model (Gemini) may report hidden reasoning only inside totalTokens; it is billed as output.
      const input = out.usage!.inputTokens ?? 0;
      const billedOutput = out.usage!.totalTokens !== undefined ? out.usage!.totalTokens - input : (out.usage!.outputTokens ?? 0) + (out.usage!.reasoningTokens ?? 0);
      expect(billedOutput).toBeGreaterThanOrEqual(out.usage!.outputTokens ?? 0);
      expect(input + billedOutput).toBeLessThanOrEqual(8_000);
      if (out.usage!.costUsd !== undefined) {
        // A local Ollama server with no credential is declared free (billing "free"), so its calls cost 0 whatever the table says.
        const expectedCost = vendor.vendor === "ollama" ? 0 : input * 1e-6 + billedOutput * 4e-6;
        expect(out.usage!.costUsd).toBeCloseTo(expectedCost, 9);
      }
    });
  });
}
