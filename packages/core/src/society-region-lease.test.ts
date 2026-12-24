import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSocietyMeshBus } from "./society-mesh-bus.js";
import {
  buildRegionLeasePrompt,
  createMeshBusRegionLeaseTransport,
  FileRegionLeaseCoordinator,
  InMemoryRegionLeaseTransport,
  OMEGA_SOCIETY_REGION_LEASE_PROTOCOL,
  parseUnifiedDiffHunks,
  RegionLeaseProtocol,
} from "./society-region-lease.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("FileRegionLeaseCoordinator", () => {
  it("grants disjoint file, line-range, and symbol leases cleanly", () => {
    const coord = new FileRegionLeaseCoordinator({ contextMarginLines: 5, now: () => 1_000 });

    const r1 = coord.acquire("agent1", [
      { path: "./src/router.ts", range: { startLine: 10, endLine: 25 }, placement: "top" },
      { path: "src/utils.ts", symbols: ["formatDate"] },
    ]);
    expect(r1.ok).toBe(true);

    // Agent 2 leases a non-adjacent line range (>= 6 lines below line 25 -> startLine 31) and distinct symbol
    const r2 = coord.acquire("agent2", [
      { path: "src/router.ts", range: { startLine: 31, endLine: 50 }, placement: "bottom" },
      { path: "src/utils.ts", symbols: ["parseDuration"] },
      { path: "src/new_helper.ts" },
    ]);
    expect(r2.ok).toBe(true);
    expect(coord.activeLeases()).toHaveLength(5);
  });

  it("rejects overlapping and adjacent context-window line ranges atomically with disjoint suggestions", () => {
    const coord = new FileRegionLeaseCoordinator({ contextMarginLines: 5, now: () => 1_000 });

    const r1 = coord.acquire("agent1", [
      { path: "src/app.py", range: { startLine: 10, endLine: 20 }, placement: "top" },
    ]);
    expect(r1.ok).toBe(true);

    // Direct overlap (18..30) + safe second file (should NOT be partially granted!)
    const direct = coord.acquire("agent2", [
      { path: "src/other.py", range: { startLine: 1, endLine: 5 } },
      { path: "src/app.py", range: { startLine: 18, endLine: 30 } },
    ]);
    expect(direct.ok).toBe(false);
    if (!direct.ok) {
      expect(direct.conflicts).toHaveLength(1);
      expect(direct.conflicts[0]?.reason).toBe("line_overlap");
      expect(direct.conflicts[0]?.suggestedRange).toEqual({ startLine: 26, endLine: 38 });
      expect(direct.conflicts[0]?.suggestedPlacement).toBe("bottom");
    }
    // Atomic rollback: agent2 holds zero leases
    expect(coord.activeLeases({ agentId: "agent2" })).toHaveLength(0);

    // Adjacent context-window overlap: line 23 is within 5 lines of line 20
    const adjacent = coord.acquire("agent2", [
      { path: "src/app.py", range: { startLine: 23, endLine: 30 } },
    ]);
    expect(adjacent.ok).toBe(false);
    if (!adjacent.ok) {
      expect(adjacent.conflicts[0]?.reason).toBe("adjacent_context_overlap");
      expect(adjacent.conflicts[0]?.suggestedRange).toEqual({ startLine: 26, endLine: 33 });
    }

    // Accepting the suggested disjoint range succeeds immediately
    const negotiated = coord.acquire("agent2", [
      { path: "src/app.py", range: { startLine: 26, endLine: 33 }, placement: "bottom" },
    ]);
    expect(negotiated.ok).toBe(true);
  });

  it("rejects symbol-level and whole-file conflicts cleanly", () => {
    const coord = new FileRegionLeaseCoordinator({ now: () => 5_000 });

    expect(
      coord.acquire("agent1", [{ path: "src/auth.ts", symbols: ["verifyToken", "signJwt"] }]).ok,
    ).toBe(true);
    expect(coord.acquire("agent1", [{ path: "src/config.ts" }]).ok).toBe(true);

    const symClash = coord.acquire("agent2", [{ path: "src/auth.ts", symbols: ["signJwt"] }]);
    expect(symClash.ok).toBe(false);
    if (!symClash.ok) {
      expect(symClash.conflicts[0]?.reason).toBe("symbol_overlap");
      expect(symClash.conflicts[0]?.suggestedPlacement).toBe("helper_module");
    }

    const wholeFileClash = coord.acquire("agent2", [
      { path: "src/config.ts", range: { startLine: 1, endLine: 10 } },
    ]);
    expect(wholeFileClash.ok).toBe(false);
    if (!wholeFileClash.ok) {
      expect(wholeFileClash.conflicts[0]?.reason).toBe("whole_file");
    }
  });

  it("supports TTL expiry, automatic sweep, lease renewal, and takeover", () => {
    let clock = 10_000;
    const coord = new FileRegionLeaseCoordinator({ defaultTtlMs: 5_000, now: () => clock });

    const r1 = coord.acquire("agent1", [
      { path: "src/index.ts", range: { startLine: 1, endLine: 20 } },
    ]);
    expect(r1.ok).toBe(true);

    // Renew at t=14_000 -> new expiry 19_000
    clock = 14_000;
    const renewed = coord.renew("agent1");
    expect(renewed).toHaveLength(1);
    expect(renewed[0]?.expiresAtMs).toBe(19_000);
    expect(renewed[0]?.renewedCount).toBe(1);

    // Still locked at t=18_999
    clock = 18_999;
    expect(
      coord.acquire("agent2", [{ path: "src/index.ts", range: { startLine: 1, endLine: 20 } }]).ok,
    ).toBe(false);

    // Expired at t=19_000 -> agent2 takes over cleanly
    clock = 19_000;
    const takeover = coord.acquire("agent2", [
      { path: "src/index.ts", range: { startLine: 1, endLine: 20 } },
    ]);
    expect(takeover.ok).toBe(true);
    expect(coord.activeLeases({ agentId: "agent1" })).toHaveLength(0);
    expect(coord.activeLeases({ agentId: "agent2" })).toHaveLength(1);
  });

  it("verifies unified diff boundaries and flags unleased or peer-colliding hunks", () => {
    const coord = new FileRegionLeaseCoordinator({ contextMarginLines: 5, now: () => 1_000 });
    coord.acquire("agent1", [{ path: "src/server.ts", range: { startLine: 5, endLine: 15 } }]);
    coord.acquire("agent2", [{ path: "src/server.ts", range: { startLine: 30, endLine: 45 } }]);

    const cleanDiff = [
      "diff --git a/src/server.ts b/src/server.ts",
      "--- a/src/server.ts",
      "+++ b/src/server.ts",
      "@@ -8,3 +8,4 @@",
      " line8",
      "+added",
      "diff --git a/src/helper_a.ts b/src/helper_a.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/helper_a.ts",
      "@@ -0,0 +1,3 @@",
      "+export const ok = true;",
    ].join("\n");

    const okCheck = coord.verifyDiffBoundaries("agent1", cleanDiff);
    expect(okCheck.ok).toBe(true);
    expect(okCheck.hunks).toHaveLength(2);
    expect(okCheck.violations).toHaveLength(0);

    const badDiff = [
      "diff --git a/src/server.ts b/src/server.ts",
      "--- a/src/server.ts",
      "+++ b/src/server.ts",
      "@@ -27,2 +27,3 @@",
      "+too close to agent2 lease 30-45",
      "diff --git a/src/unleased.ts b/src/unleased.ts",
      "--- a/src/unleased.ts",
      "+++ b/src/unleased.ts",
      "@@ -1,1 +1,2 @@",
      "+oops",
    ].join("\n");

    const badCheck = coord.verifyDiffBoundaries("agent1", badDiff);
    expect(badCheck.ok).toBe(false);
    expect(badCheck.violations.map((v) => v.reason)).toEqual([
      "overlaps_peer_lease",
      "unleased_file",
    ]);
    expect(parseUnifiedDiffHunks(badDiff)).toHaveLength(2);
  });

  it("rejects path traversal and invalid line ranges", () => {
    const coord = new FileRegionLeaseCoordinator();
    expect(() => coord.acquire("agent1", [{ path: "../etc/passwd" }])).toThrow(TypeError);
    expect(() =>
      coord.acquire("agent1", [{ path: "src/a.ts", range: { startLine: 10, endLine: 5 } }]),
    ).toThrow(RangeError);
  });
});

describe("RegionLeaseProtocol & Transports", () => {
  it("runs the full 3-phase handshake over InMemoryRegionLeaseTransport", async () => {
    const coord = new FileRegionLeaseCoordinator({ contextMarginLines: 5, now: () => 2_000 });
    const transport = new InMemoryRegionLeaseTransport();
    const proto = new RegionLeaseProtocol(coord, transport, { now: () => 2_000 });

    await proto.publishPlan(
      "agent1",
      ["agent2"],
      [{ path: "src/shared.ts", range: { startLine: 1, endLine: 10 }, placement: "top" }],
    );
    const a1 = await proto.negotiateAndAcquire(
      "agent1",
      ["agent2"],
      [{ path: "src/shared.ts", range: { startLine: 1, endLine: 10 }, placement: "top" }],
    );
    expect(a1.result.ok).toBe(true);

    // Agent 2 tries overlapping region -> receives inbox plan+lease, gets negotiate rejection
    const a2First = await proto.negotiateAndAcquire(
      "agent2",
      ["agent1"],
      [{ path: "src/shared.ts", range: { startLine: 12, endLine: 20 } }],
    );
    expect(a2First.inbox).toHaveLength(2);
    expect(a2First.result.ok).toBe(false);

    // Agent 2 shifts to suggested disjoint region (16..24) -> succeeds
    const a2Second = await proto.negotiateAndAcquire(
      "agent2",
      ["agent1"],
      [{ path: "src/shared.ts", range: { startLine: 16, endLine: 24 }, placement: "bottom" }],
    );
    expect(a2Second.result.ok).toBe(true);

    // Agent 1 verifies diff and releases
    const done = await proto.completeAndVerify(
      "agent1",
      ["agent2"],
      "diff --git a/src/shared.ts b/src/shared.ts\n--- a/src/shared.ts\n+++ b/src/shared.ts\n@@ -2,2 +2,3 @@\n+x\n",
    );
    expect(done.ok).toBe(true);
    expect(coord.activeLeases({ agentId: "agent1" })).toHaveLength(0);
    expect(
      transport.history().every((e) => e.protocol === OMEGA_SOCIETY_REGION_LEASE_PROTOCOL),
    ).toBe(true);
  });

  it("integrates directly with Omega's native SocietyMeshBus", async () => {
    const bus = createSocietyMeshBus({ now: () => 3_000 });
    const transport = createMeshBusRegionLeaseTransport(bus);
    const coord = new FileRegionLeaseCoordinator({ now: () => 3_000 });
    const proto = new RegionLeaseProtocol(coord, transport, { now: () => 3_000 });

    await proto.publishPlan(
      "worker-a",
      ["worker-b"],
      [{ path: "lib/core.ts", range: { startLine: 1, endLine: 12 } }],
    );
    const { inbox, result } = await proto.negotiateAndAcquire(
      "worker-b",
      ["worker-a"],
      [{ path: "lib/core.ts", range: { startLine: 30, endLine: 45 } }],
    );
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.phase).toBe("plan");
    expect(result.ok).toBe(true);
  });

  it("generates deterministic top/bottom tie-breaking prompts", () => {
    const p1 = buildRegionLeasePrompt({ agentId: "agent1", peers: ["agent2"] });
    const p2 = buildRegionLeasePrompt({ agentId: "agent2", peers: ["agent1"] });
    expect(p1).toContain("near the TOP");
    expect(p2).toContain("VERY BOTTOM");
  });

  it("produces a conflict-free 3-way git merge when two agents edit disjoint leased regions of the same file", () => {
    const repoDir = mkdtempSync(join(tmpdir(), "omega-region-lease-git-"));
    tempDirs.push(repoDir);

    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repoDir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });

    git(["init", "-b", "main"]);
    const baseLines = Array.from(
      { length: 40 },
      (_, i) => `export const line_${i + 1} = ${i + 1};`,
    );
    writeFileSync(join(repoDir, "shared.ts"), `${baseLines.join("\n")}\n`);
    git(["add", "shared.ts"]);
    git(["commit", "-m", "base"]);

    const coord = new FileRegionLeaseCoordinator({ contextMarginLines: 5, now: () => 1_000 });
    expect(
      coord.acquire("agent1", [{ path: "shared.ts", range: { startLine: 1, endLine: 10 } }]).ok,
    ).toBe(true);
    expect(
      coord.acquire("agent2", [{ path: "shared.ts", range: { startLine: 30, endLine: 40 } }]).ok,
    ).toBe(true);

    // Branch 1: agent1 edits line 3 (within 1..10)
    git(["checkout", "-b", "branch-agent1"]);
    const b1Lines = [...baseLines];
    b1Lines[2] = "export const line_3 = 300; // edited by agent1";
    writeFileSync(join(repoDir, "shared.ts"), `${b1Lines.join("\n")}\n`);
    const diff1 = git(["diff"]);
    expect(coord.verifyDiffBoundaries("agent1", diff1).ok).toBe(true);
    git(["commit", "-am", "agent1 edit"]);

    // Branch 2: agent2 edits line 36 (within 30..40)
    git(["checkout", "main"]);
    git(["checkout", "-b", "branch-agent2"]);
    const b2Lines = [...baseLines];
    b2Lines[35] = "export const line_36 = 3600; // edited by agent2";
    writeFileSync(join(repoDir, "shared.ts"), `${b2Lines.join("\n")}\n`);
    const diff2 = git(["diff"]);
    expect(coord.verifyDiffBoundaries("agent2", diff2).ok).toBe(true);
    git(["commit", "-am", "agent2 edit"]);

    // 3-way merge onto main succeeds cleanly with BOTH agents' edits preserved!
    git(["checkout", "main"]);
    git(["merge", "--no-edit", "branch-agent1"]);
    git(["merge", "--no-edit", "branch-agent2"]);

    const merged = readFileSync(join(repoDir, "shared.ts"), "utf8");
    expect(merged).toContain("export const line_3 = 300; // edited by agent1");
    expect(merged).toContain("export const line_36 = 3600; // edited by agent2");
  });
});
