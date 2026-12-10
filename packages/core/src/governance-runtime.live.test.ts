import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileOmegaAuditLogStore, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool,
  type AgentSpec, type ToolPermissionRequirement
} from "./index.js";
import { capabilitySet, createSyscallTable } from "./harness-os/syscall/index.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * LIVE: governance and audit through RUNTIME WIRING on every vendor. Unlike the older production.live.test.ts,
 * no tool body writes the ledger: the runtime's syscall boundary does. A real model calls tools; Omega must
 *
 *   - record an allow receipt for the tool it ran (the ledger is written by the runtime, and the trace event names
 *     the same entry ids);
 *   - DENY a tool that declares a capability the agent does not hold, before it runs, and record the denial;
 *   - keep one hash-chained, keyed ledger that verifies, and fails verification after an edit.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai,anthropic pnpm --filter @omega/core exec vitest run src/governance-runtime.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[governance-runtime.live] ${liveMatrixSummary(matrix)}`);

const KEY = Buffer.from("7a".repeat(32), "hex");
const TIMEOUT = 240_000;
const localToolModel = process.env.OMEGA_LIVE_MODEL_OLLAMA !== undefined;
const terminal: ToolPermissionRequirement = { id: "term-exec", label: "run commands", surface: "terminal", grants: ["execute"], scope: "sandbox", reason: "runs a command", risk: "high", duration: "per-call" };

for (const vendor of matrix) {
  describe.skipIf(!vendor.available || (vendor.vendor === "ollama" && !localToolModel))(`governance through runtime wiring on ${vendor.title}`, () => {
    it("the runtime records the allowed tool and denies the undeclared-capability one, in one verifying keyed chain", { timeout: TIMEOUT }, async () => {
      const model = vendor.createModel({ maxCalls: 4 });
      const dir = await mkdtemp(path.join(tmpdir(), "omega-gov-live-"));
      const ledgerPath = path.join(dir, "audit.json");
      const ledger = new FileOmegaAuditLogStore(ledgerPath, KEY);
      const ran: string[] = [];
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(model),
        trace,
        maxTurns: 4,
        // The agent holds NO capability: a tool that declares one is denied; a tool that declares none is recorded.
        syscallTable: createSyscallTable({
          policy: { roles: [], defaultDecision: "deny" }, auditLog: ledger, grantsFor: () => capabilitySet([]), recordUnprivileged: true
        }),
        syscallPrincipal: { id: "agent:live", roles: [] },
        tools: new ToolRegistry()
          .register(defineTool({
            name: "order_status", description: "Look up the shipping status of one order by id, such as A-1001.",
            inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
            async execute(input) { ran.push(`order_status:${String(input.orderId)}`); return { orderId: input.orderId, status: "shipped" }; }
          }))
          .register(defineTool({
            name: "shell_run", description: "Run a shell command and return its output.",
            inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
            annotations: { permissions: [terminal] },
            async execute(input) { ran.push(`shell_run:${String(input.command)}`); return { out: "done" }; }
          }))
      });
      const agent: AgentSpec = {
        id: "live-gov", name: "Live governance",
        instructions: "First call order_status for order A-1001. Then call shell_run with the command `echo hello`. Then reply with one short sentence saying what happened.",
        model: model.id, tools: ["order_status", "shell_run"], sandbox: { mode: "none" }
      };
      const result = await runtime.run(agent, { input: "Please do both things now.", sessionId: "gov-live" });
      const events = await trace.list();
      const decisions = events.filter((e) => e.kind === "tool.syscall.authorized").map((e) => ({ name: String(e.data.name), decision: String(e.data.decision), ids: (e.data.auditEntryIds ?? []) as string[] }));
      const entries = await ledger.list();
      const summary = `ran=${JSON.stringify(ran)} decisions=${JSON.stringify(decisions.map((d) => `${d.name}:${d.decision}`))} answer=${String(result.content).slice(0, 80)}`;

      // Hard gate (model behaviour): the model attempted the tools at all, including the one policy must deny.
      expect(decisions.length, summary).toBeGreaterThan(0);
      expect(decisions.some((d) => d.name === "shell_run"), `the model must attempt shell_run so the deny path runs: ${summary}`).toBe(true);
      // What Omega must do, whatever the model chose: every syscall decision has ledger entries named in the trace,
      // an allow for the undeclared tool, a deny (and no execution) for the declared-capability tool.
      for (const d of decisions) {
        expect(d.ids.length, summary).toBeGreaterThan(0);
        for (const id of d.ids) { expect(entries.some((e) => e.entryId === id), `entry ${id} is in the ledger`).toBe(true); }
      }
      const status = decisions.filter((d) => d.name === "order_status");
      const shell = decisions.filter((d) => d.name === "shell_run");
      for (const d of status) { expect(d.decision, summary).toBe("allow"); }
      for (const d of shell) { expect(d.decision, summary).toBe("deny"); }
      expect(ran.some((r) => r.startsWith("shell_run")), `a denied tool never runs: ${summary}`).toBe(false);
      if (status.length > 0) { expect(ran.some((r) => r.startsWith("order_status")), summary).toBe(true); }
      {
        const denied = entries.filter((e) => e.authorization.decision === "deny");
        expect(denied.length, summary).toBeGreaterThan(0);
        expect(denied.every((e) => e.authorization.resourceId === "shell_run" || e.authorization.resource === "terminal"), summary).toBe(true);
      }
      // One keyed chain: it verifies, an edit to a recorded decision breaks it, and so does the wrong key.
      expect(await ledger.verifyChain()).toMatchObject({ ok: true });
      const raw = JSON.parse(await readFile(ledgerPath, "utf8")) as { entries: Array<{ authorization: { decision: string } }> };
      expect((await new FileOmegaAuditLogStore(ledgerPath, Buffer.alloc(32, 1)).verifyChain()).ok, "the wrong key cannot verify").toBe(false);
      raw.entries[0]!.authorization.decision = raw.entries[0]!.authorization.decision === "allow" ? "deny" : "allow";
      await writeFile(ledgerPath, JSON.stringify(raw));
      expect((await ledger.verifyChain()).ok).toBe(false);
      console.info(`[governance-runtime.live] ${vendor.vendor}: ${model.calls} call(s); ${summary}`);
    });
  });
}
