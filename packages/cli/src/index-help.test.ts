import { describe, expect, it, vi } from "vitest";
import { completeReference } from "./complete-reference.test-helper.js";
import { main } from "./index.js";

describe("root CLI help", () => {
  it("advertises the strict no-UI code-worker proof handoff (complete reference: the sliced every-flag text)", async () => {
    const output = completeReference();
    expect(output).toContain("omega code-worker proof");
    expect(output).toContain("--prototype-readiness-out .omega/no-ui-prototype-readiness.json");
    expect(output).toContain("--require-no-ui-prototype-ready");
    expect(output).toContain("--agent-orchestration-receipt .omega/agent-orchestration.receipt.json");
    expect(output).toContain("--dispatch-run-eval .omega/dispatch-run.eval.json");
    expect(output).toContain("--worker-pool-eval .omega/worker-pool.eval.json");
    expect(output).toContain("--worker-recovery-execution .omega/worker-recovery-execution.json");
    expect(output).toContain("--require-realtime-speech --speech-provider audio-compatible --speech-base-url url");
    expect(output).toContain("--speech-provider-conformance .omega/speech-provider-conformance.json");
    expect(output).toContain("--require-speech-provider-conformance-ready");
    expect(output).toContain("--require-patch-integration");
    expect(output).toContain("--require-patch-lifecycle");
    expect(output).toContain("--require-code-worker-patch-integration-ready");
    expect(output).toContain("--require-code-worker-patch-lifecycle-ready");
    expect(output).toContain("--benchmark-score-ladder-run-chain-receipt .omega/bench-score-ladder-run-chain.receipt.json");
    expect(output).toContain("--benchmark-score-ladder-cycle-run-receipt .omega/bench-score-ladder-cycle-run.receipt.json");
    expect(output).toContain("--benchmark-score-loop-repair-cycle-compare-receipt .omega/bench-score-loop-repair-cycle-compare.receipt.json");
    expect(output).toContain("omega bench top5-priority-plan score-loop.json");
    expect(output).toContain("omega bench score-ladder-plan score-loop.json");
    expect(output).toContain("omega bench score-ladder-run-chain ladder-plan.json");
    expect(output).toContain("omega bench score-ladder-cycle-run ladder-plan.json");
    expect(output).toContain("omega bench score-loop-next score-loop.json");
    expect(output).toContain("omega bench score-loop-run-next score-loop.json");
    expect(output).toContain("omega bench score-loop-run-chain score-loop.json");
    expect(output).toContain("omega bench score-loop-repair-chain dispatch-plan.json");
    expect(output).toContain("omega bench score-loop-repair-cycle-compare");
    expect(output).toContain("--repair-cycle-run-receipt receipt.json");
    expect(output).toContain("--previous-score-loop before.json");
    expect(output).toContain("--next-score-loop after.json");
    expect(output).toContain("omega bench score-loop-cycle score-loop.json");
    expect(output).toContain("omega bench score-loop-cycle-run score-loop.json");
    expect(output).toContain("omega speech-provider check --speech-provider audio-compatible --speech-base-url url");
    expect(output).toContain("omega delegated-work dispatch-run-eval <dispatchRunRecordId>");
    expect(output).toContain("--out .omega/dispatch-run.eval.json");
    expect(output).toContain("omega delegated-work worker-pool-eval <workerPoolRecordId>");
    expect(output).toContain("--out .omega/worker-pool.eval.json");
    expect(output).toContain("omega prototype artifact-plan [--readiness .omega/no-ui-prototype-readiness.json] [--out .omega/no-ui-artifact-plan-summary.json] [--commands-out .omega/no-ui-artifact-plan.commands.sh] [--next-command-out .omega/no-ui-next-command.sh]");
  });

  const capture = async (argv: string[]): Promise<string> => {
    let output = "";
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      output += chunk.toString();
      return true;
    });
    const originalExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await main(argv);
    } finally {
      write.mockRestore();
      process.exitCode = originalExitCode;
    }
    return output;
  };

  it("bare `omega` shows a SHORT welcome (two steps to chat), not the command wall", async () => {
    const out = await capture([]);
    expect(out).toContain("omega setup");
    expect(out).toContain("omega chat");
    expect(out).toMatch(/two steps/i);
    expect(out).toContain("omega --help");
    // The welcome must NOT dump the full enterprise reference.
    expect(out).not.toContain("--prototype-readiness-out");
    expect(out).not.toContain("omega code-worker proof");
    expect(out.split("\n").length).toBeLessThan(20);
  });

  it("`omega --help` shows curated common commands + a pointer to the full reference (not 283 lines)", async () => {
    const out = await capture(["--help"]);
    expect(out).toContain("Getting started:");
    expect(out).toContain("omega setup");
    expect(out).toContain("omega chat");
    expect(out).toContain("omega doctor");
    expect(out).toContain("accounts");
    expect(out).toContain("usage");
    expect(out).toContain("limits");
    expect(out).toContain("omega help --all"); // the pointer to every public command
    // Curated: the paragraph-long flag lists do NOT appear here.
    expect(out).not.toContain("--prototype-readiness-out");
    expect(out).not.toContain("--speech-provider-conformance-ready");
    // The Omega runtime API server's usage (the hosted product's) is never advertised; `omega serve` for a Studio project is.
    expect(out).not.toContain("omega serve --spec");
    expect(out).toContain("omega serve --token-file <path>");
    expect(out).toContain("omega -c"); // how a person uses it every day stands first
    expect(out.split("\n").length).toBeLessThan(36);
  });

  it("`omega serve` never starts without a bearer token: it says how to give one, binds nothing and exits 1", async () => {
    let error = "";
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      error += chunk.toString();
      return true;
    });
    const originalExitCode = process.exitCode;
    const originalToken = process.env.OMEGA_SERVE_TOKEN;
    try {
      delete process.env.OMEGA_SERVE_TOKEN;
      process.exitCode = undefined;
      await main(["serve", "--port", "0"]);
      expect(process.exitCode).toBe(1);
    } finally {
      write.mockRestore();
      process.exitCode = originalExitCode;
      if (originalToken !== undefined) process.env.OMEGA_SERVE_TOKEN = originalToken;
    }
    expect(error).toContain("omega serve needs a bearer token");
    expect(error).toContain("--token-file");
  }, 30_000);

  it("the complete every-flag reference carries every flag (`omega help --all` prints its synopsis)", async () => {
    const out = completeReference();
    expect(out).toContain("--prototype-readiness-out .omega/no-ui-prototype-readiness.json");
    expect(out).toContain("omega code-worker proof");
    expect(out).not.toContain("omega serve --spec");
  });

  // H1 regression: `<cmd> --help` for a side-effecting command must SHOW help and RETURN, never
  // execute. `omega worker --help` previously fell through to the stdin-reading worker and HUNG
  // (silent, exit 143). Every side-effect command must render the reference and exit cleanly.
  it("side-effect commands render --help instead of executing/hanging (serve/run/validate/worker-run/worker)", async () => {
    for (const cmd of ["serve", "run", "validate", "worker-run", "worker"]) {
      const out = await capture([cmd, "--help"]);
      expect(out).toContain("omega"); // the command reference, not command output/hang
      expect(out).not.toContain("listening on"); // serve must not have bound a port
    }
  }, 30_000);
});
