import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { attributeCommand } from "./attribute-command.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cap() {
  let out = "";
  let errOut = "";
  return {
    io: {
      stdout: { write: (c: string) => { out += c; return true as const; } },
      stderr: { write: (c: string) => { errOut += c; return true as const; } },
    },
    get: () => out,
    getErr: () => errOut,
  };
}

async function writeTmp(dir: string, name: string, content: unknown): Promise<string> {
  const p = path.join(dir, name);
  await writeFile(p, JSON.stringify(content), "utf8");
  return p;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A minimal RunOutput for tests. */
const baseRunOutput = {
  id: "run-test-001",
  agentId: "agent-001",
  sessionId: "sess-001",
  content: "The agent output something wrong.",
  messages: [],
  toolResults: [],
  learningItems: [],
  memoriesWritten: [],
  traceId: "trace-test-001",
};

/** A memory block that was recalled into the run — expected to be the top cause. */
const memoryBlockRead = {
  eventId: "evt-mem-001",
  memoryBlockId: "mem-bad-context",
  scope: "agent",
  retrievalScore: 0.9,
  contentExcerpt: "bad context was fed into the agent",
};

/** Run output wrapper input with a recalled memory. */
function makeMemoryTraceInput() {
  return {
    output: {
      ...baseRunOutput,
      memoriesRecalled: [
        {
          id: "mem-bad-context",
          scope: "agent",
          content: "bad context was fed into the agent",
          tags: [],
          importance: 0.9,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    },
    memoryReads: [memoryBlockRead],
    attributedAt: "2026-01-01T00:00:00.000Z",
  };
}

/** A run output (root shape) that represents a skill/adapter error. */
function makeAdapterErrorInput() {
  return {
    output: {
      ...baseRunOutput,
    },
    skillAdapterUses: [
      {
        eventId: "evt-tool-001",
        name: "bad-adapter",
        version: "1.0.0",
        errorResult: true,
      },
    ],
    attributedAt: "2026-01-01T00:00:00.000Z",
  };
}

// ---------------------------------------------------------------------------
// [CONTROL] memory block fed a bad output → top cause + rollback ref
// ---------------------------------------------------------------------------

describe("omega attribute — memory block cause", () => {
  it("[CONTROL] memory block that fed a bad output appears as top cause with rollback ref; exit 0", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-attribute-"));
    const p = await writeTmp(dir, "trace.json", makeMemoryTraceInput());

    const c = cap();
    const code = await attributeCommand(["--trace", p], c.io);

    expect(code).toBe(0);
    const stdout = c.get();

    // Top candidate should be the memory block.
    expect(stdout).toContain("memory_block");
    expect(stdout).toContain("mem-bad-context");

    // Must show a rollback ref.
    expect(stdout).toContain("restore_memory");
  });

  it("[CONTROL] memory block is top cause in --json mode; applied is absent (not a proposal)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-attribute-"));
    const p = await writeTmp(dir, "trace.json", makeMemoryTraceInput());

    const c = cap();
    const code = await attributeCommand(["--trace", p, "--json"], c.io);

    expect(code).toBe(0);
    const parsed = JSON.parse(c.get());
    expect(parsed.protocol).toBe("omega-causal-attribution/v0");
    expect(parsed.candidates[0].kind).toBe("memory_block");
    expect(parsed.candidates[0].artifactId).toBe("mem-bad-context");
    expect(parsed.candidates[0].rollbackRef.opKind).toBe("restore_memory");
    expect(parsed.candidates[0].rollbackRef.targetId).toBe("mem-bad-context");
  });
});

// ---------------------------------------------------------------------------
// [CONTROL] --rollback <causeId> → ONE reversible op (applied:false)
// ---------------------------------------------------------------------------

describe("omega attribute --rollback", () => {
  it("[CONTROL] --rollback produces ONE reversible rollback op with applied:false; exit 0", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-attribute-"));
    const p = await writeTmp(dir, "trace.json", makeMemoryTraceInput());

    // First get the candidateId from a dry run.
    const dryC = cap();
    await attributeCommand(["--trace", p, "--json"], dryC.io);
    const attribution = JSON.parse(dryC.get());
    const topCandidateId = attribution.candidates[0].id as string;

    // Now request a rollback proposal.
    const c = cap();
    const code = await attributeCommand(["--trace", p, "--rollback", topCandidateId, "--json"], c.io);

    expect(code).toBe(0);

    // The command emits TWO JSON lines: attribution first, then the proposal.
    const lines = c.get().trim().split("\n").filter((l) => l.trim() !== "");
    expect(lines.length).toBeGreaterThanOrEqual(2);

    const proposal = JSON.parse(lines[lines.length - 1]!);
    expect(proposal.protocol).toBe("omega-rollback-proposal/v0");
    expect(proposal.applied).toBe(false);
    expect(proposal.irreversible).toBe(false);
    expect(proposal.op.kind).toBe("restore_memory");
    expect(proposal.candidateId).toBe(topCandidateId);
  });

  it("[CONTROL] --rollback with unknown causeId exits 1 (fail-closed)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-attribute-"));
    const p = await writeTmp(dir, "trace.json", makeMemoryTraceInput());

    const c = cap();
    const code = await attributeCommand(["--trace", p, "--rollback", "ca-nonexistent-id-0000"], c.io);

    expect(code).toBe(1);
    expect(c.getErr()).toContain("rollback proposal failed");
  });

  it("--rollback for a skill/adapter error produces retire_adapter op with applied:false", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-attribute-"));
    const p = await writeTmp(dir, "trace.json", makeAdapterErrorInput());

    const dryC = cap();
    await attributeCommand(["--trace", p, "--json"], dryC.io);
    const attribution = JSON.parse(dryC.get());
    const topCandidateId = attribution.candidates[0].id as string;

    const c = cap();
    const code = await attributeCommand(["--trace", p, "--rollback", topCandidateId, "--json"], c.io);

    expect(code).toBe(0);
    const lines = c.get().trim().split("\n").filter((l) => l.trim() !== "");
    const proposal = JSON.parse(lines[lines.length - 1]!);
    expect(proposal.applied).toBe(false);
    expect(proposal.op.kind).toBe("retire_adapter");
    expect(proposal.op.adapterName).toBe("bad-adapter");
  });
});

// ---------------------------------------------------------------------------
// [CONTROL] missing / invalid trace → non-zero exit, fail-closed
// ---------------------------------------------------------------------------

describe("omega attribute — fail-closed on bad input", () => {
  it("[CONTROL] missing --trace flag exits 2", async () => {
    const c = cap();
    const code = await attributeCommand([], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("--trace");
  });

  it("[CONTROL] non-existent trace file exits 2", async () => {
    const c = cap();
    const code = await attributeCommand(["--trace", "/no/such/trace.json"], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("cannot read file");
  });

  it("[CONTROL] invalid JSON trace file exits 2", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-attribute-"));
    const p = path.join(dir, "bad.json");
    await writeFile(p, "{ not json", "utf8");

    const c = cap();
    const code = await attributeCommand(["--trace", p], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("not valid JSON");
  });

  it("[CONTROL] unrecognisable JSON shape exits 2", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-attribute-"));
    const p = await writeTmp(dir, "unknown.json", { foo: "bar", baz: 42 });

    const c = cap();
    const code = await attributeCommand(["--trace", p], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("does not look like");
  });
});

// ---------------------------------------------------------------------------
// Additional coverage
// ---------------------------------------------------------------------------

describe("omega attribute — additional coverage", () => {
  it("help flag exits 0 and prints usage", async () => {
    const c = cap();
    const code = await attributeCommand(["--help"], c.io);
    expect(code).toBe(0);
    expect(c.get()).toContain("omega attribute");
  });

  it("help names the RunOutput input and where it comes from, not a CLI-written file (F-032)", async () => {
    const c = cap();
    const code = await attributeCommand(["--help"], c.io);
    expect(code).toBe(0);
    const help = c.get();
    // The accepted input is a RunOutput JSON written from SDK code (runtime.run()), not a CLI artifact.
    expect(help).toContain("RunOutput");
    expect(help).toContain("runtime.run()");
    expect(help).toContain("traceEvents");
    // It must say plainly that no CLI command writes this file, and name the outputs that are rejected.
    expect(help).toMatch(/No CLI command writes this file/);
    expect(help).toContain("--trace-out");
  });

  it("accepts an existing OmegaCausalAttribution JSON as input", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-attribute-"));

    // Build a real attribution first and dump it.
    const input = makeMemoryTraceInput();
    const inputPath = await writeTmp(dir, "input.json", input);
    const buildC = cap();
    await attributeCommand(["--trace", inputPath, "--json"], buildC.io);
    const attribution = JSON.parse(buildC.get());

    // Write the attribution itself as input — command should accept it.
    const attrPath = await writeTmp(dir, "attribution.json", attribution);
    const c = cap();
    const code = await attributeCommand(["--trace", attrPath, "--json"], c.io);
    expect(code).toBe(0);
    const parsed = JSON.parse(c.get());
    expect(parsed.protocol).toBe("omega-causal-attribution/v0");
    expect(parsed.fingerprint).toBe(attribution.fingerprint);
  });

  it("RunOutput at root (no wrapper) is coerced and produces attribution; exit 0", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-attribute-"));

    // RunOutput at root + memoryReads at root (wrapping shape with explicit arrays)
    const rootInput = {
      ...baseRunOutput,
      memoryReads: [memoryBlockRead],
    };
    const p = await writeTmp(dir, "root-output.json", rootInput);

    const c = cap();
    const code = await attributeCommand(["--trace", p, "--json"], c.io);
    expect(code).toBe(0);
    const parsed = JSON.parse(c.get());
    expect(parsed.runId).toBe("run-test-001");
    expect(parsed.candidates.length).toBeGreaterThan(0);
  });

  it("text output contains score and rollbackRef info for each candidate", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-attribute-"));
    const p = await writeTmp(dir, "trace.json", makeMemoryTraceInput());

    const c = cap();
    const code = await attributeCommand(["--trace", p], c.io);
    expect(code).toBe(0);

    const stdout = c.get();
    expect(stdout).toContain("score=");
    expect(stdout).toContain("rollback.opKind=");
    expect(stdout).toContain("rollback.targetId=");
  });
});
