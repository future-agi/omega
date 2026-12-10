import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { livingAgentsCommand, type LivingAgentsCommandIo } from "./living-agents-command.js";

function harness(): { io: LivingAgentsCommandIo; lines: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "omega-la-"));
  const lines: string[] = [];
  return {
    io: { stdout: { write: (s: string) => { lines.push(s); return true; } }, stateDir: dir, now: () => "2026-06-22T00:00:00.000Z" },
    lines
  };
}

describe("living-agents-command — the moat's operator surface", () => {
  it("deploy → record → history reflects the execution-graded score (durable across invocations)", async () => {
    const { io, lines } = harness();
    expect(await livingAgentsCommand(["deploy", "--agent", "bot", "--tenant", "t", "--spec", "answer questions"], io)).toBe(0);
    expect(await livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "q1", "--outcome", "success", "--score", "1"], io)).toBe(0);
    expect(await livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "q2", "--outcome", "failure", "--score", "0"], io)).toBe(0);
    lines.length = 0;
    expect(await livingAgentsCommand(["history", "--agent", "bot", "--tenant", "t"], io)).toBe(0);
    const out = lines.join("");
    expect(out).toContain("v0");
    expect(out).toContain("graded=2");
    expect(out).toContain("rate=0.500");
  });

  it("TENANT ISOLATION: the same agentId in two tenants is independent", async () => {
    const { io, lines } = harness();
    await livingAgentsCommand(["deploy", "--agent", "bot", "--tenant", "A", "--spec", "s"], io);
    await livingAgentsCommand(["deploy", "--agent", "bot", "--tenant", "B", "--spec", "s"], io);
    await livingAgentsCommand(["record", "--agent", "bot", "--tenant", "A", "--input", "x", "--outcome", "success", "--score", "1"], io);
    lines.length = 0;
    await livingAgentsCommand(["history", "--agent", "bot", "--tenant", "B", "--json"], io);
    expect(JSON.parse(lines.join("")).versions[0].score.graded).toBe(0); // B unaffected by A's run
  });

  it("record/history on an undeployed agent fails closed", async () => {
    const { io } = harness();
    await expect(livingAgentsCommand(["history", "--agent", "ghost", "--tenant", "t"], io)).rejects.toThrow(/no agent/);
    await expect(livingAgentsCommand(["record", "--agent", "ghost", "--tenant", "t", "--input", "x", "--outcome", "success"], io)).rejects.toThrow(/no agent/);
  });

  it("rejects an invalid outcome (fail-closed on bad input)", async () => {
    const { io } = harness();
    await livingAgentsCommand(["deploy", "--agent", "bot", "--tenant", "t", "--spec", "s"], io);
    await expect(
      livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "x", "--outcome", "bogus"], io)
    ).rejects.toThrow(/outcome must be/);
  });

  it("list shows deployed agents and respects the tenant filter", async () => {
    const { io, lines } = harness();
    await livingAgentsCommand(["deploy", "--agent", "a1", "--tenant", "t", "--spec", "s"], io);
    await livingAgentsCommand(["deploy", "--agent", "a2", "--tenant", "other", "--spec", "s"], io);
    lines.length = 0;
    await livingAgentsCommand(["list", "--tenant", "t", "--json"], io);
    expect(JSON.parse(lines.join(""))).toEqual([{ tenant: "t", agentId: "a1" }]);
  });

  it("rejects a --score outside 0..1 and records nothing (F-044)", async () => {
    const { io, lines } = harness();
    await livingAgentsCommand(["deploy", "--agent", "bot", "--tenant", "t", "--spec", "s"], io);
    await expect(
      livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "x", "--outcome", "success", "--score", "7"], io)
    ).rejects.toThrow(/--score must be a number from 0 to 1/);
    await expect(
      livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "x", "--outcome", "success", "--score", "abc"], io)
    ).rejects.toThrow(/--score must be a number from 0 to 1/);
    lines.length = 0;
    await livingAgentsCommand(["history", "--agent", "bot", "--tenant", "t", "--json"], io);
    expect(JSON.parse(lines.join("")).versions[0].score.graded).toBe(0);
    // Boundaries stay valid.
    expect(await livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "x", "--outcome", "success", "--score", "0"], io)).toBe(0);
    expect(await livingAgentsCommand(["record", "--agent", "bot", "--tenant", "t", "--input", "x", "--outcome", "success", "--score", "1"], io)).toBe(0);
  });

  it("help states the pass rule history applies (F-044)", async () => {
    const { io, lines } = harness();
    expect(await livingAgentsCommand(["help"], io)).toBe(0);
    const help = lines.join("");
    expect(help).toMatch(/only runs recorded with --score are graded/);
    expect(help).toMatch(/--score >= 1 counts as passed/);
    expect(help).toMatch(/--outcome is informational/);
  });

  it("OME-1357: rollback restores an applied AgentSpec modification via rollbackAgentSpecModification", async () => {
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { applyAgentSpecModification, proposeAgentSpecModification } = await import("@omega/core");
    const { io, lines } = harness();
    const original = {
      id: "bot",
      name: "Bot",
      instructions: "v1 instructions",
      model: { provider: "echo", model: "echo" },
      tools: ["search"]
    };
    const proposal = proposeAgentSpecModification(
      original as never,
      { toolFailures: { search: 4 } },
      { toolFailureThreshold: 3, fallbackTools: { search: "search_fallback" } } as never
    );
    const applied = applyAgentSpecModification(original as never, proposal, {
      baseline: { t1: { passed: true }, t2: { passed: false } },
      candidate: { t1: { passed: true }, t2: { passed: true } }
    } as never);
    const appliedFile = join(io.stateDir!, "applied.json");
    const outFile = join(io.stateDir!, "restored.json");
    writeFileSync(appliedFile, JSON.stringify(applied), "utf8");
    const code = await livingAgentsCommand(["rollback", "--applied", appliedFile, "--out", outFile, "--json"], io);
    expect(code).toBe(0);
    const restored = JSON.parse(lines.join(""));
    expect(restored.tools).toEqual(["search"]);
  });
});
