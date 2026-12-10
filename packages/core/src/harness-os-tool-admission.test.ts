// Omega Agent Harness OS - governed tool admission (Phase 2D.3) tests.
//
// `createGovernedToolAdmission` is the seam where forge-created tools enter the toolkit ONLY through
// the promotion kernel: executed empowerment probes -> ONE honest strong execution receipt -> the ONE
// `decidePromotion` -> durable ledger entry (promote AND refusal) -> persistence IFF receipt-backed
// promote. These tests drive the REAL flow: real bash/node probe execution against a materialized tool
// file, a real file-backed `ForgedToolStore`, and a real durable JSONL `PromotionLedger` - no mocks of
// the path under test.

import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutePort, ExecuteResult } from "./executed-reality-gate.js";
import type { OutcomeProbe } from "./capability-empowerment.js";
import { FileForgedToolStore, makeForgedToolRecord, type ForgedToolRecord } from "./forged-tool-persistence.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import {
  TOOL_ADMISSION_VERIFIER_ID,
  createGovernedToolAdmission
} from "./harness-os/promotion/tool-admission.js";

const FORGER_ID = "agent-forger-1";
const NOW = "2026-07-02T00:00:00.000Z";

const tmpDirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-tool-admit-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const bashExecute = (script: string): ExecuteResult => {
  const r = spawnSync("bash", ["-lc", script], { encoding: "utf8", timeout: 20000 });
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.signal === "SIGTERM" };
};

// The proven code body (same convention as capability-admission): nm -> cm^-1 = round(1e7/nm).
const REAL_BODY = "const convert = (input) => ({ cm: Math.round(1e7 / input.nm) });";

function candidateTool(): ForgedToolRecord {
  return makeForgedToolRecord({
    name: "nm_to_wavenumber",
    description: "Convert wavelength in nm to wavenumber in cm^-1.",
    inputSchemaProperties: { nm: { type: "number" } },
    code: REAL_BODY,
    capability: "spectral unit conversion"
  });
}

/** A probe that invokes the materialized tool FILE (like a real container tool) and checks the outcome. */
const gainProbe = (dir: string, nm: number, expected: number): OutcomeProbe => ({
  id: `convert-${nm}nm`,
  script: `test "$(node '${join(dir, "tool.js")}' ${nm} 2>/dev/null)" = "${expected}"`
});

/** Port FACTORY: the environment WITH a tool body materialized to tool.js, or WITHOUT it (file absent). */
function envPort(dir: string, body: string | null, alsoInEnv?: () => void): ExecutePort {
  const toolFile = join(dir, "tool.js");
  return async (script) => {
    if (body === null) {
      if (existsSync(toolFile)) unlinkSync(toolFile);
    } else {
      writeFileSync(toolFile, `${body}\nprocess.stdout.write(String(convert({ nm: Number(process.argv[2]) }).cm));\n`);
    }
    alsoInEnv?.();
    return bashExecute(script);
  };
}

function readLedgerFile(path: string): { decision: { decision: string } }[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { decision: { decision: string } });
}

type PolicyReport = { reasonCodes: string[]; rules: { ruleId: string; status: string }[] };

describe("harness-os governed tool admission - forge tools enter the toolkit ONLY through the kernel", () => {
  it("(a) genuine capability gain, no regression => receipt-backed promote, STORED, ledger holds the promote", async () => {
    const dir = scratch();
    const storePath = join(dir, "forged-tools.json");
    const ledgerPath = join(dir, "promotions.jsonl");
    const store = new FileForgedToolStore(storePath);
    const ledger = createPromotionLedger(() => NOW, { filePath: ledgerPath });
    const admit = createGovernedToolAdmission({ ledger, nowIso: () => NOW });

    const res = await admit({
      candidate: candidateTool(),
      forgedByAgentId: FORGER_ID,
      store,
      probes: [gainProbe(dir, 633, 15798), gainProbe(dir, 532, 18797)],
      executeWithout: envPort(dir, null),
      executeWith: envPort(dir, REAL_BODY)
    });

    expect(res.admitted).toBe(true);
    expect(res.decision.decision).toBe("promote");
    expect(res.delta?.dReachable).toBe(2);
    expect(res.delta?.newlyReached).toEqual(["convert-633nm", "convert-532nm"]);
    expect(res.reason).toContain("admitted");

    // The receipt is HONEST fresh execution: strong tier, execution oracle, independent probe harness.
    expect(res.receipt.status).toBe("passed");
    expect(res.receipt.verifier.id).toBe(TOOL_ADMISSION_VERIFIER_ID);
    expect(res.receipt.verifier.kind).toBe("execution");
    expect(res.receipt.verifier.trustTier).toBe("strong");
    expect(res.receipt.verifier.independent).toBe(true);
    // One check per probe + the delta summary, each carrying measured evidence.
    expect(res.receipt.checks.map((c) => c.id)).toEqual(["probe:convert-633nm", "probe:convert-532nm", "empowerment-delta"]);
    expect(res.receipt.checks.every((c) => c.status === "passed")).toBe(true);
    expect(res.receipt.checks[0]!.metadata).toMatchObject({ baselineReached: false, withToolReached: true });

    // Anti-theater proof: the toolkit actually changed - the record is real data on disk.
    expect(store.load()).toHaveLength(1);
    expect(readFileSync(storePath, "utf8")).toContain("nm_to_wavenumber");

    // The DECISION is durable: the JSONL ledger holds the promote (readable by a cold process).
    expect(ledger.size()).toBe(1);
    const entries = readLedgerFile(ledgerPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.decision.decision).toBe("promote");
  });

  it("(b) regression => kernel veto via no-failed-receipt, NOT stored, refusal durable with the failed check visible", async () => {
    const dir = scratch();
    const storePath = join(dir, "forged-tools.json");
    const ledgerPath = join(dir, "promotions.jsonl");
    const store = new FileForgedToolStore(storePath);
    const ledger = createPromotionLedger(() => NOW, { filePath: ledgerPath });
    const admit = createGovernedToolAdmission({ ledger, nowIso: () => NOW });

    // An EXISTING ability: existing.js answers "ok" at baseline. Installing the candidate clobbers it
    // (broken body), so the tool gains its own outcomes while REGRESSING an existing one.
    const existingFile = join(dir, "existing.js");
    const writeGoodExisting = (): void => writeFileSync(existingFile, `process.stdout.write("ok");\n`);
    const writeBrokenExisting = (): void => writeFileSync(existingFile, `process.stdout.write("broken");\n`);
    const existingProbe: OutcomeProbe = {
      id: "existing-ability",
      script: `test "$(node '${existingFile}' 2>/dev/null)" = "ok"`
    };

    const res = await admit({
      candidate: candidateTool(),
      forgedByAgentId: FORGER_ID,
      store,
      probes: [existingProbe, gainProbe(dir, 633, 15798)],
      executeWithout: envPort(dir, null, writeGoodExisting),
      executeWith: envPort(dir, REAL_BODY, writeBrokenExisting)
    });

    expect(res.admitted).toBe(false);
    expect(res.decision.decision).toBe("reject");
    expect(res.delta?.regressed).toEqual(["existing-ability"]);
    expect(res.reason).toContain("refused");

    // The regression is a FAILED check on the receipt (both the probe check and the delta summary).
    expect(res.receipt.status).toBe("failed");
    const probeCheck = res.receipt.checks.find((c) => c.id === "probe:existing-ability");
    expect(probeCheck?.status).toBe("failed");
    const deltaCheck = res.receipt.checks.find((c) => c.id === "empowerment-delta");
    expect(deltaCheck?.status).toBe("failed");
    expect(deltaCheck?.metadata).toMatchObject({ regressed: ["existing-ability"] });

    // The kernel refused for the right reason: the no-failed-receipt rule fired.
    const report = res.decision.metadata?.promotionPolicy as PolicyReport;
    expect(report.reasonCodes).toContain("failed_receipt");

    // NOT stored; the refusal (with the failed check inside its receipt) is durable in the ledger.
    expect(store.load()).toHaveLength(0);
    expect(existsSync(storePath)).toBe(false);
    const entries = readLedgerFile(ledgerPath) as unknown as {
      decision: { decision: string; groundTruthReceipts: { checks: { id: string; status: string }[] }[] };
    }[];
    expect(entries).toHaveLength(1);
    expect(entries[0]!.decision.decision).toBe("reject");
    const ledgeredChecks = entries[0]!.decision.groundTruthReceipts[0]!.checks;
    expect(ledgeredChecks.find((c) => c.id === "probe:existing-ability")?.status).toBe("failed");
  });

  it("(c) probe execution failure => fail-closed non-promote, NOT stored, refusal recorded", async () => {
    const dir = scratch();
    const storePath = join(dir, "forged-tools.json");
    const store = new FileForgedToolStore(storePath);
    const ledger = createPromotionLedger(() => NOW, { filePath: join(dir, "promotions.jsonl") });
    const admit = createGovernedToolAdmission({ ledger, nowIso: () => NOW });

    // The execution environment is DOWN: every probe run throws. No demonstrated control anywhere =>
    // zero delta => the summary check fails => kernel reject. Never a success from an error path.
    const downPort: ExecutePort = async () => {
      throw new Error("execution environment unavailable");
    };

    const res = await admit({
      candidate: candidateTool(),
      forgedByAgentId: FORGER_ID,
      store,
      probes: [gainProbe(dir, 633, 15798)],
      executeWithout: downPort,
      executeWith: downPort
    });

    expect(res.admitted).toBe(false);
    expect(res.decision.decision).toBe("reject");
    expect(res.delta?.dReachable).toBe(0);
    expect(res.receipt.status).toBe("failed");
    expect(store.load()).toHaveLength(0);
    expect(existsSync(storePath)).toBe(false);
    expect(ledger.size()).toBe(1);
    expect(ledger.list()[0]!.decision.decision).toBe("reject");
  });

  it("(d) self-authored-grader honesty: verifier != producer passes the rule; producer==verifier is refused", async () => {
    const dir = scratch();
    const store = new FileForgedToolStore(join(dir, "forged-tools.json"));
    const ledger = createPromotionLedger(() => NOW, { filePath: join(dir, "promotions.jsonl") });
    const admit = createGovernedToolAdmission({ ledger, nowIso: () => NOW });
    const measurement = {
      probes: [gainProbe(dir, 633, 15798), gainProbe(dir, 532, 18797)],
      executeWithout: envPort(dir, null),
      executeWith: envPort(dir, REAL_BODY)
    };

    // Honest case: the verifier is the probe harness, never the author - the rule PASSES for real.
    const honest = await admit({ candidate: candidateTool(), forgedByAgentId: FORGER_ID, store, ...measurement });
    expect(honest.admitted).toBe(true);
    expect(honest.receipt.verifier.id).toBe(TOOL_ADMISSION_VERIFIER_ID);
    expect(honest.receipt.verifier.id).not.toBe(FORGER_ID);
    const honestReport = honest.decision.metadata?.promotionPolicy as PolicyReport;
    expect(honestReport.rules.find((r) => r.ruleId === "verifier-independent-of-producer")?.status).toBe("pass");

    // Counter-proof the rule is LIVE (not vacuously green): were the producer the grader identity,
    // the same measurement is refused with self_authored_grader - and nothing is stored.
    const freshStore = new FileForgedToolStore(join(dir, "forged-tools-2.json"));
    const selfGraded = await admit({
      candidate: candidateTool(),
      forgedByAgentId: TOOL_ADMISSION_VERIFIER_ID,
      store: freshStore,
      ...measurement
    });
    expect(selfGraded.admitted).toBe(false);
    expect(selfGraded.decision.decision).toBe("reject");
    const selfReport = selfGraded.decision.metadata?.promotionPolicy as PolicyReport;
    expect(selfReport.reasonCodes).toContain("self_authored_grader");
    expect(freshStore.load()).toHaveLength(0);
    expect(ledger.size()).toBe(2);
  });
});

describe("governed tool admission - subjectKind is parameterizable (default 'tool')", () => {
  const reachedProbe: OutcomeProbe = { id: "o1", script: "true" };
  const unreached: ExecutePort = async () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: false });
  const reached: ExecutePort = async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false });

  it("defaults to subject kind 'tool' on both the subject and the receipt (unchanged behavior)", async () => {
    const dir = scratch();
    const ledger = createPromotionLedger(() => NOW, { filePath: join(dir, "promotions.jsonl") });
    const admit = createGovernedToolAdmission({ ledger, nowIso: () => NOW });
    const res = await admit({
      candidate: candidateTool(),
      forgedByAgentId: FORGER_ID,
      store: new FileForgedToolStore(join(dir, "tools.json")),
      probes: [reachedProbe],
      executeWithout: unreached,
      executeWith: reached
    });
    expect(res.decision.decision).toBe("promote");
    expect(res.decision.subject.kind).toBe("tool");
    expect(res.receipt.subject.kind).toBe("tool");
  });

  it("stamps subject kind 'skill' consistently on the subject AND the receipt when requested", async () => {
    const dir = scratch();
    const ledger = createPromotionLedger(() => NOW, { filePath: join(dir, "promotions.jsonl") });
    const admit = createGovernedToolAdmission({ ledger, nowIso: () => NOW });
    const res = await admit({
      candidate: candidateTool(),
      forgedByAgentId: FORGER_ID,
      store: new FileForgedToolStore(join(dir, "tools.json")),
      probes: [reachedProbe],
      executeWithout: unreached,
      executeWith: reached,
      subjectKind: "skill"
    });
    // No subject_kind_mismatch: contract, subject, and receipt all agree on 'skill', so it promotes.
    expect(res.admitted).toBe(true);
    expect(res.decision.decision).toBe("promote");
    expect(res.decision.subject.kind).toBe("skill");
    expect(res.receipt.subject.kind).toBe("skill");
    expect(res.receipt.verifier.id).toBe(TOOL_ADMISSION_VERIFIER_ID); // verifier independence preserved
  });
});
