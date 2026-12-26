import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import {
  HOSTED_CI_RUN_51900673316_BASELINE,
  buildHostedCiDemoReport,
  formatDemoTerminalWalkthrough,
  renderInteractiveDemoHtml,
  runInteractiveSwarmDemo,
} from "./demo.js";

const tempDirs: string[] = [];

function makeOutDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-swarm-demo-test-")));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("omega-swarm live interactive demo & HTML5 Visual Control Room", () => {
  it("executes all 5 real zero-mock stages end-to-end and writes self-contained HTML", async () => {
    const outDir = makeOutDir();
    const report = await runInteractiveSwarmDemo({
      outDir,
      html: true,
      quiet: true,
    });

    expect(report.allPassed).toBe(true);
    expect(report.receiptSha256).toMatch(/^[0-9a-f]{64}$/);

    // Stage 1: 10,000-node fractal swarm + BigInt budget $0.000000 overshoot.
    expect(report.stage1FractalScale.passed).toBe(true);
    expect(report.stage1FractalScale.blueprintId).toBe("enterprise-engineering-org");
    expect(report.stage1FractalScale.nodeCount).toBe(10_000);
    expect(report.stage1FractalScale.budgetOvershootMicroUsd).toBe("0");
    expect(report.stage1FractalScale.ledgerInvariantHolds).toBe(true);
    expect(report.stage1FractalScale.elasticLifecyclePassed).toBe(true);
    expect(report.stage1FractalScale.projection.zoom0PayloadKb).toBeLessThan(2);
    expect(report.stage1FractalScale.projection.zoom1PayloadKb).toBeLessThan(20);

    // Stage 2: Real localhost OmegaNodeDaemon + Streamable HTTP MCP Server.
    expect(report.stage2MeshAndMcp.passed).toBe(true);
    expect(report.stage2MeshAndMcp.unauthorizedNodeBlocked).toBe(true);
    expect(report.stage2MeshAndMcp.execSha256Verified).toBe(true);
    expect(report.stage2MeshAndMcp.driveSyncVerified).toBe(true);
    expect(report.stage2MeshAndMcp.unauthorizedMcpBlocked).toBe(true);
    expect(report.stage2MeshAndMcp.mcpSessionHeaderPresent).toBe(true);
    expect(report.stage2MeshAndMcp.mcpToolCount).toBeGreaterThanOrEqual(31);
    expect(report.stage2MeshAndMcp.mcpResourceCount).toBeGreaterThanOrEqual(5);

    // Stage 3: Real git worktrees + SemanticLeaseGraph pre-write block + 2-wave merge + blind test.
    expect(report.stage3GitWorktree.passed).toBe(true);
    expect(report.stage3GitWorktree.baseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(report.stage3GitWorktree.mergedMainSha).toMatch(/^[0-9a-f]{40}$/);
    expect(report.stage3GitWorktree.preWriteConflictBlocked).toBe(true);
    expect(report.stage3GitWorktree.mergeWaves.length).toBe(2);
    expect(report.stage3GitWorktree.blindSelfVerifyBlocked).toBe(true);
    expect(report.stage3GitWorktree.blindTestExitCode).toBe(0);
    expect(report.stage3GitWorktree.autoMergeAllowed).toBe(true);

    // Stage 4: Real SpeculativeArena shadow-fork race + early loser abort.
    expect(report.stage4SpeculativeArena.passed).toBe(true);
    expect(report.stage4SpeculativeArena.winnerRunnerId).toBe("fast");
    expect(report.stage4SpeculativeArena.earlyAborted).toBe(true);
    expect(report.stage4SpeculativeArena.tokensSavedByEarlyKill).toBeGreaterThan(0);

    // Stage 5: Time-Machine fork + OrgGenome evolution + SHA-256 Merkle Proof Card + tamper test.
    expect(report.stage5InventionsAndMerkle.passed).toBe(true);
    expect(report.stage5InventionsAndMerkle.upstreamReusePct).toBeGreaterThan(90);
    expect(report.stage5InventionsAndMerkle.genomeCostReductionPct).toBeGreaterThanOrEqual(50);
    expect(report.stage5InventionsAndMerkle.genomeRollbackVerified).toBe(true);
    expect(report.stage5InventionsAndMerkle.merkleRoot).toMatch(/^[0-9a-f]{64}$/);
    expect(report.stage5InventionsAndMerkle.merkleAllInclusionsVerified).toBe(true);
    expect(report.stage5InventionsAndMerkle.merkleTamperDetected).toBe(true);
    expect(report.stage5InventionsAndMerkle.merkleAcceptedForMerge).toBe(true);
    expect(report.stage5InventionsAndMerkle.merkleBlindViolations).toBe(0);
    expect(report.stage5InventionsAndMerkle.capabilityAttenuationEnforced).toBe(true);

    // Verify self-contained HTML5 Visual Control Room file (>5 KB, zero external CDN deps).
    expect(report.htmlPath).toBeDefined();
    const htmlPath = report.htmlPath ?? "";
    expect(existsSync(htmlPath)).toBe(true);
    const html = readFileSync(htmlPath, "utf8");
    expect(Buffer.byteLength(html, "utf8")).toBeGreaterThan(5_000);
    expect(html).toContain("<!doctype html>");
    expect(html).toContain(report.stage3GitWorktree.mergedMainSha);
    expect(html).toContain(report.stage5InventionsAndMerkle.merkleRoot);
    expect(html).toContain("Simulate 1-Byte Tamper Attack");
    expect(html).toContain("Fork Counterfactual Branch");
    expect(html).toContain("Capy Swarms vs. Omega Swarm Fabric");
    expect(html).not.toMatch(/<script[^>]+src\s*=\s*["']https?:/i);
    expect(html).not.toMatch(/<link[^>]+href\s*=\s*["']https?:/i);
  }, 30_000);

  it("renders hosted CI run 51900673316 Control Room HTML and ANSI walkthrough", () => {
    const ciReport = buildHostedCiDemoReport();
    expect(ciReport.allPassed).toBe(true);
    expect(ciReport.receiptSha256).toBe(HOSTED_CI_RUN_51900673316_BASELINE.receiptSha256);

    const html = renderInteractiveDemoHtml(ciReport);
    expect(Buffer.byteLength(html, "utf8")).toBeGreaterThan(5_000);
    expect(html).toContain(HOSTED_CI_RUN_51900673316_BASELINE.runId);
    expect(html).toContain(HOSTED_CI_RUN_51900673316_BASELINE.suite8RealWork.mergedCommitSha);
    expect(html).toContain(HOSTED_CI_RUN_51900673316_BASELINE.suite8RealWork.merkleRoot);
    expect(html).not.toMatch(/<script[^>]+src\s*=\s*["']https?:/i);

    const walkthrough = formatDemoTerminalWalkthrough(ciReport);
    expect(walkthrough).toContain("ALL 5 STAGES VERIFIED PASS");
    expect(walkthrough).toContain("Claude Code");
    expect(walkthrough).toContain("Cursor");
    expect(walkthrough).toContain("Codex");
    expect(walkthrough).toContain("Antigravity");
  });

  it("writes JSON output to custom stdout stream when json=true and html=false", async () => {
    const stream = new PassThrough();
    const chunks: string[] = [];
    stream.on("data", (chunk: Buffer) => {
      chunks.push(chunk.toString("utf8"));
    });
    const report = await runInteractiveSwarmDemo({
      html: false,
      json: true,
      quiet: false,
      stdout: stream,
    });
    expect(report.htmlPath).toBeUndefined();
    const parsed = JSON.parse(chunks.join("")) as { allPassed?: boolean };
    expect(parsed.allPassed).toBe(true);
  }, 30_000);
});
