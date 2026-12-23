import { societyMemberToolEventToToolResult } from "./elastic-member-tool-events.js";
import { describe, expect, it } from "vitest";
import { InMemoryOmegaDelegatedWorkArtifactStore } from "@omega/core";
import {
  buildIndependentReviewReceipt,
  computeDiffHash,
  deriveIndependentReviewVerdict,
  fileList,
  diffParts,
  filesNotShown,
  formatIndependentReviewReceipt,
  NoReviewVerdict,
  runIndependentReview,
  type IndependentReviewDelegate,
  type IndependentReviewDelegateOutput,
  type IndependentReviewDelegateRequest,
  type IndependentReviewRequest
} from "./independent-review.js";
import { hasUnclearBlocking, parseIndependentReviewText, readCodedVerdict } from "./independent-review-parse.js";
import { createDelegatedWorkArtifactSink } from "./independent-review-artifact-sink.js";
import {
  createPromptWorkflowSlashCommands,
  type PromptWorkflowSlashContext
} from "./prompt-workflow-surface.js";
import type { IndependentReviewRunner } from "./independent-review.js";

const SAMPLE_DIFF = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 111..222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,2 +1,3 @@",
  " const x = 1;",
  "+const y = 2;",
  "-const z = 3;"
].join("\n");

const SAMPLE_STAT = { files: 1, insertions: 1, deletions: 1 };

function delegateReturning(output: IndependentReviewDelegateOutput): {
  readonly delegate: IndependentReviewDelegate;
  readonly seen: IndependentReviewDelegateRequest[];
} {
  const seen: IndependentReviewDelegateRequest[] = [];
  return {
    seen,
    delegate: {
      async review(request: IndependentReviewDelegateRequest): Promise<IndependentReviewDelegateOutput> {
        seen.push(request);
        return output;
      }
    }
  };
}

function request(overrides: Partial<IndependentReviewRequest> = {}): IndependentReviewRequest {
  return { diff: SAMPLE_DIFF, scope: "uncommitted", stat: SAMPLE_STAT, ...overrides };
}

describe("computeDiffHash", () => {
  it("is a deterministic sha-256 hex bound to the exact bytes", () => {
    const hash = computeDiffHash(SAMPLE_DIFF);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(computeDiffHash(SAMPLE_DIFF)).toBe(hash);
    expect(computeDiffHash(`${SAMPLE_DIFF}\n+extra`)).not.toBe(hash);
  });
});

describe("parseIndependentReviewText", () => {
  it("extracts findings and summary from free text", () => {
    const parsed = parseIndependentReviewText(
      [
        "Summary: parser change looks risky",
        "VERDICT: fail",
        "- [blocking] off-by-one in loop bound src/app.ts:7",
        "* warning: missing null check",
        "1) nit: rename z",
        "not a finding line"
      ].join("\n")
    );
    expect(parsed).not.toHaveProperty("verdict");
    expect(parsed.summary).toBe("parser change looks risky");
    expect(parsed.findings).toEqual([
      { severity: "blocking", summary: "off-by-one in loop bound src/app.ts:7", file: "src/app.ts", line: 7 },
      { severity: "warning", summary: "missing null check" },
      { severity: "info", summary: "rename z" }
    ]);
  });

});

describe("blocking findings in other forms", () => {
  it.each([
    "- **[blocking]** boom a.ts:1",
    "- **Blocking:** boom a.ts:1",
    "**Blocking** — boom a.ts:1",
    "1. `[critical]` boom a.ts:1",
    "### [Blocking] boom a.ts:1",
    "- [blocking] No check of the input a.ts:1",
    "> - [blocking] boom a.ts:1",
    "+ [blocking] boom a.ts:1",
    "– [blocking] boom a.ts:1",
    "- [ ] [blocking] boom a.ts:1"
  ])("reads %j", (line) => {
    expect(parseIndependentReviewText(line).findings.map((finding) => finding.severity)).toEqual(["blocking"]);
  });
  it.each([
    "| [blocking] | boom | a.ts:1 |",
    "**- [blocking]** boom a.ts:1",
    "| [blocking] | returns 0 |",
    "| High | boom | a.ts:1 |",
    "| 1 | high | boom |",
    "- Severity: **high** - boom",
    "- (high) boom",
    "No critical check of these findings",
    "## Blocking findings",
    "Severity: [ blocking ] boom",
    "- Severity: blocking - boom",
    "- (blocking) boom",
    "- [blocker] boom",
    "- [blocking]",
    "- a.ts:1 [blocking] boom",
    "- [warning] boom [blocking]",
    "No critical check of the input a.ts:1"
  ])("finds %j unclear", (line) => {
    expect(hasUnclearBlocking(line)).toBe(true);
    expect(readCodedVerdict(`${line}\nVERDICT a1b2c3d4e5f6: pass`, "a1b2c3d4e5f6")).toBeUndefined();
  });
  it.each(["No blocking findings.", "Blocking findings: none", "Blocking: none", "- [blocking] n/a", "| Blocking | 0 |", "- [critical] No issues found.", "There are no blocking or critical issues.", "It is not blocking.", "No high or critical findings.", "High: none", "- [warning] high memory use a.ts:1", "SUMMARY: a high-level change", "- **[warning]** a blocking call in a loop a.ts:1", "- [blocking] none", "- [warning] a non-blocking call blocks"])("has nothing in %j", (line) => {
    expect(hasUnclearBlocking(line)).toBe(false);
    expect(parseIndependentReviewText(line).findings.some((finding) => finding.severity === "blocking")).toBe(false);
  });
});

describe("the tool rows of the reviewer", () => {
  it.each([
    ["independent-reviewer", "reviewer:file_read"],
    ["member-1", "society:file_read"]
  ])("names those of %s %s", (memberId, name) => {
    const result = { id: "1", name: "file_read", ok: true, content: "" };
    expect(societyMemberToolEventToToolResult({ memberId, subtaskId: "s", objective: "o", result }).name).toBe(name);
  });
});

describe("another verdict in the answer", () => {
  it.each(["Final verdict: fail", "1. VERDICT: fail", "| VERDICT | fail |", "My verdict is fail."])("does not pass beside %j", (line) => {
    expect(readCodedVerdict(`${line}\nVERDICT a1b2c3d4e5f6: pass`, "a1b2c3d4e5f6")).toBeUndefined();
  });
});

describe("readCodedVerdict", () => {
  it.each([
    ["SUMMARY: fine\nVERDICT a1b2c3: pass", "pass"],
    ["SUMMARY: fine\n\n**VERDICT a1b2c3: pass**\n", "pass"],
    ["## Verdict `A1B2C3`: Pass.", "pass"],
    ["The verdict line of the parser changed.\nVERDICT a1b2c3: pass", undefined],
    ["VERDICT a1b2c3: fail", "fail"],
    ["VERDICT a1b2c3: fail\nVERDICT a1b2c3: pass", "fail"],
    ["VERDICT a1b2c3: pass\nVERDICT a1b2c3: fail", "fail"]
  ])("reads %j as %s", (text, verdict) => {
    expect(readCodedVerdict(text, "a1b2c3")).toBe(verdict);
  });

  it.each([
    "",
    "LGTM",
    "VERDICT: pass",
    "Result: pass",
    "VERDICT 999999: pass",
    "VERDICT a1b2c3: pass|fail",
    "VERDICT a1b2c3: pass or fail",
    "VERDICT a1b2c3: pass, but the tests are missing",
    "VERDICT a1b2c3: passed with doubts",
    "I would write VERDICT a1b2c3: pass",
    "VERDICT a1b2c3: pass\nOne more thing: I did not read b.ts.",
    "VERDICT: fail\nVERDICT a1b2c3: pass",
    "- verdict: unsure\nVERDICT a1b2c3: pass",
    "Use a1b2c3 for a pass.\nVERDICT a1b2c3: pass"
  ])("reads no verdict in %j", (text) => {
    expect(readCodedVerdict(text, "a1b2c3")).toBeUndefined();
  });
});

describe("deriveIndependentReviewVerdict", () => {
  it("prefers structured fields over parsed text", () => {
    const derived = deriveIndependentReviewVerdict({
      text: "VERDICT: pass",
      verdict: "fail",
      findings: [{ severity: "blocking", summary: "structured blocking" }],
      summary: "explicit summary"
    });
    expect(derived.verdict).toBe("fail");
    expect(derived.summary).toBe("explicit summary");
    expect(derived.findings).toHaveLength(1);
  });

  it("derives fail from a blocking finding when no explicit verdict is given", () => {
    const derived = deriveIndependentReviewVerdict({
      text: "- [blocking] boom src/x.ts:2\n- info: minor"
    });
    expect(derived.verdict).toBe("fail");
    // findings sort blocking-first
    expect(derived.findings.map((f) => f.severity)).toEqual(["blocking", "info"]);
    expect(derived.summary).toContain("requested changes");
  });

  it("keeps the reviewer's pass when there is no blocking finding", () => {
    const derived = deriveIndependentReviewVerdict({ text: "- info: tiny nit", verdict: "pass" });
    expect(derived.verdict).toBe("pass");
    expect(derived.summary).toContain("no blocking issues");
  });

  it("makes a blocking finding a fail, also beside a pass", () => {
    expect(deriveIndependentReviewVerdict({ text: "- [blocking] boom", verdict: "pass" }).verdict).toBe("fail");
  });

  it.each(["", "- info: tiny nit", "VERDICT: pass", "Result: LGTM"])("gives no verdict for the text %j alone", (text) => {
    expect(() => deriveIndependentReviewVerdict({ text })).toThrow(NoReviewVerdict);
  });
});

describe("buildIndependentReviewReceipt", () => {
  it("binds the receipt id to the diff hash and counts blocking findings", () => {
    const hash = computeDiffHash(SAMPLE_DIFF);
    const receipt = buildIndependentReviewReceipt({
      diffHash: hash,
      stat: SAMPLE_STAT,
      diffChars: SAMPLE_DIFF.length,
      reviewedChars: SAMPLE_DIFF.length,
      truncated: false,
      scope: "uncommitted",
      reviewer: { label: "society reviewer", freshContext: true },
      verdict: "fail",
      findings: [
        { severity: "info", summary: "note" },
        { severity: "blocking", summary: "bug" }
      ],
      summary: "changes requested",
      reviewedAt: "2026-07-05T00:00:00.000Z",
      artifact: { stored: false }
    });
    expect(receipt.protocol).toBe("omega-independent-review-receipt/v0");
    expect(receipt.receiptId).toBe(`independent-review-${hash.slice(0, 16)}`);
    expect(receipt.diff.hash).toBe(hash);
    expect(receipt.diff.algorithm).toBe("sha256");
    expect(receipt.passed).toBe(false);
    expect(receipt.blockingCount).toBe(1);
    expect(receipt.findingCount).toBe(2);
    // blocking sorts first
    expect(receipt.findings[0]?.severity).toBe("blocking");
    expect(receipt.reviewer.freshContext).toBe(true);
  });
});

describe("runIndependentReview", () => {
  it("hands the diff hash to the delegate, builds a bound receipt, and stores it as an artifact", async () => {
    const store = new InMemoryOmegaDelegatedWorkArtifactStore();
    const sink = createDelegatedWorkArtifactSink(store);
    const { delegate, seen } = delegateReturning({
      text: "",
      verdict: "fail",
      findings: [{ severity: "blocking", summary: "leak in handler src/app.ts:7", file: "src/app.ts", line: 7 }],
      model: "gemini-3.5-flash"
    });

    const result = await runIndependentReview({
      request: request(),
      delegate,
      reviewer: { label: "independent society delegate", freshContext: true },
      artifactSink: sink,
      now: () => new Date("2026-07-05T12:00:00.000Z")
    });

    const hash = computeDiffHash(SAMPLE_DIFF);
    expect(seen[0]?.diffHash).toBe(hash);
    expect(result.receipt.verdict).toBe("fail");
    expect(result.receipt.passed).toBe(false);
    expect(result.receipt.reviewer.freshContext).toBe(true);
    expect(result.receipt.reviewer.model).toBe("gemini-3.5-flash");
    expect(result.receipt.diff.hash).toBe(hash);
    expect(result.receipt.diff.truncated).toBe(false);
    expect(result.receipt.artifact.stored).toBe(true);
    expect(result.receipt.artifact.kind).toBe("code_review_receipt");
    expect(result.receipt.artifact.ref).toContain("omega://delegated-work-artifact-records/");

    // the artifact really landed in the store, as a code_review_receipt carrying the diff hash
    const stored = await store.get(result.receipt.artifact.id!);
    expect(stored?.kind).toBe("code_review_receipt");
    expect(stored?.artifact.metadata).toMatchObject({ diffHash: hash, freshContext: true, verdict: "fail" });
    expect((stored?.artifact as { status?: string }).status).toBe("changes_requested");

    expect(result.json).toContain("\"independentReview\"");
    expect(JSON.parse(result.json).independentReview.receiptId).toBe(`independent-review-${hash.slice(0, 16)}`);
  });

  it("hashes the full diff but only shows the delegate a capped copy", async () => {
    const bigDiff = `${SAMPLE_DIFF}\n${"+x".repeat(20_000)}`;
    const { delegate, seen } = delegateReturning({ text: "", verdict: "pass" });
    const result = await runIndependentReview({
      request: request({ diff: bigDiff, promptCharCap: 100 }),
      delegate,
      reviewer: { label: "delegate", freshContext: true }
    });
    expect(seen[0]?.diff.length).toBe(100);
    expect(seen[0]?.truncated).toBe(true);
    expect(seen[0]?.diffHash).toBe(computeDiffHash(bigDiff));
    expect(result.receipt.diff.hash).toBe(computeDiffHash(bigDiff));
    expect(result.receipt.diff.truncated).toBe(true);
    expect(result.receipt.diff.chars).toBe(bigDiff.length);
    expect(result.receipt.diff.reviewedChars).toBe(100);
    // no sink → honest not-stored, no throw
    expect(result.receipt.artifact.stored).toBe(false);
  });

  it("records a passing verdict when the delegate approves and no blocking finding exists", async () => {
    const { delegate } = delegateReturning({ text: "- info: tiny nit", verdict: "pass" });
    const result = await runIndependentReview({
      request: request(),
      delegate,
      reviewer: { label: "delegate", freshContext: true }
    });
    expect(result.receipt.verdict).toBe("pass");
    expect(result.receipt.passed).toBe(true);
    expect(result.receipt.blockingCount).toBe(0);
  });

  it.each([
    ["never answers", () => new Promise<IndependentReviewDelegateOutput>(() => {})],
    [
      "ignores the abort and approves later",
      () => new Promise<IndependentReviewDelegateOutput>((resolve) => setTimeout(() => resolve({ text: "", verdict: "pass" }), 60))
    ]
  ])("ends without a verdict and stores nothing when the delegate %s", async (_name, answer) => {
    let signal: AbortSignal | undefined;
    const stored: unknown[] = [];
    const run = runIndependentReview({
      request: request({ timeoutMs: 20 }),
      delegate: {
        review(asked) {
          signal = asked.signal;
          return answer();
        }
      },
      reviewer: { label: "delegate", freshContext: true },
      artifactSink: { store: async (verdict) => (stored.push(verdict), { id: "x" }) }
    });
    await expect(run).rejects.toThrow(NoReviewVerdict);
    await expect(run).rejects.toThrow("the reviewer did not finish in time");
    expect(signal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(stored).toEqual([]);
  });

  it("says how long the reviewer took", async () => {
    const { delegate } = delegateReturning({ text: "", verdict: "pass" });
    const result = await runIndependentReview({ request: request(), delegate, reviewer: { label: "delegate", freshContext: true } });
    expect(result.receipt.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(result.human).toMatch(/ {2}elapsed: [\d.]+ s\n/u);
  });

  it("does not claim fresh context when the caller says the delegate was not fresh", async () => {
    const { delegate } = delegateReturning({ text: "", verdict: "pass" });
    const result = await runIndependentReview({
      request: request(),
      delegate,
      reviewer: { label: "same-model reviewer", freshContext: false }
    });
    expect(result.receipt.reviewer.freshContext).toBe(false);
    expect(formatIndependentReviewReceipt(result.receipt)).toContain("shared-context");
  });
});

describe("filesNotShown", () => {
  const part = (name: string, body: string): string => `diff --git a/${name} b/${name}
${body}
`;
  const diff = `${part("a.ts", "+1")}${part("dir/b c.ts", "+22")}${part("d.ts", "+diff --git a/no b/no")}`;
  it("names each file that is not whole within the first characters", () => {
    expect(filesNotShown(diff, diff.length)).toEqual([]);
    expect(filesNotShown(diff, diff.length - 1)).toEqual(["d.ts"]);
    expect(filesNotShown(diff, part("a.ts", "+1").length)).toEqual(["dir/b c.ts", "d.ts"]);
    expect(filesNotShown(diff, 3)).toEqual(["a.ts", "dir/b c.ts", "d.ts"]);
  });
  it.each([
    ["a binary file", "Binary files a/x.png and b/x.png differ"],
    ["a binary patch", "GIT binary patch\nliteral 3"],
    ["another repository's commit", "index 1111111..2222222 160000\n--- a/x.png\n+++ b/x.png\n@@ -1 +1 @@\n-Subproject commit 1\n+Subproject commit 2"]
  ])("names %s", (_name, body) => {
    const text = `${part("a.ts", "+1")}${part("x.png", body)}`;
    expect(filesNotShown(text, text.length)).toEqual(["x.png"]);
  });
  it.each(["\r", "\u2028", "\u2029"])("does not take a changed line with the break %j for git's own", (end) => {
    const text = part("a.ts", `@@ -1 +1,2 @@\n+x${end}diff --git a/b.ts b/b.ts${end}+y`);
    expect(diffParts(text).map((one) => one.file)).toEqual(["a.ts"]);
    const binary = part(`x${end}.png`, `Binary files a/x${end}.png and b/x${end}.png differ`);
    expect(filesNotShown(binary, binary.length)).toHaveLength(1);
  });
  it("takes the text of a change for what it is", () => {
    const text = part("notes.md", "index 1..2 100644\n@@ -1 +1,2 @@\n+Binary files a and b differ\n Binary files a and b differ");
    expect(filesNotShown(text, text.length)).toEqual([]);
  });
  it("lists ten names and counts the rest", () => {
    expect(fileList(["a", "b"])).toBe("a, b");
    expect(fileList(Array.from({ length: 12 }, (_, i) => `f${i}`))).toMatch(/f9 and 2 more$/u);
  });
});

describe("createDelegatedWorkArtifactSink", () => {
  it("maps pass verdict to an approved code_review_receipt with diff-hash metadata", async () => {
    const store = new InMemoryOmegaDelegatedWorkArtifactStore();
    const sink = createDelegatedWorkArtifactSink(store);
    const ref = await sink.store({
      diffHash: "abc123",
      scope: "base main",
      verdict: "pass",
      passed: true,
      findings: [],
      summary: "clean",
      reviewedAt: "2026-07-05T00:00:00.000Z",
      reviewer: { label: "delegate", freshContext: true, model: "gemini-3.5-flash" }
    });
    expect(ref.kind).toBe("code_review_receipt");
    const stored = await store.get(ref.id);
    expect((stored?.artifact as { status?: string }).status).toBe("approved");
    expect(stored?.tags).toContain("independent");
    expect(stored?.artifact.metadata).toMatchObject({ diffHash: "abc123", reviewerModel: "gemini-3.5-flash" });
  });
});

describe("formatIndependentReviewReceipt", () => {
  it("renders a pass verdict with fresh-context attribution", async () => {
    const { delegate } = delegateReturning({ text: "", verdict: "pass" });
    const result = await runIndependentReview({
      request: request(),
      delegate,
      reviewer: { label: "delegate", freshContext: true }
    });
    const human = formatIndependentReviewReceipt(result.receipt);
    expect(human).toContain("✓ independent review: pass · fresh-context reviewer");
    expect(human).toContain("findings: none");
  });

  it("renders a fail verdict with the findings list", () => {
    const receipt = buildIndependentReviewReceipt({
      diffHash: computeDiffHash(SAMPLE_DIFF),
      stat: SAMPLE_STAT,
      diffChars: SAMPLE_DIFF.length,
      reviewedChars: SAMPLE_DIFF.length,
      truncated: false,
      scope: "uncommitted",
      reviewer: { label: "delegate", freshContext: true },
      verdict: "fail",
      findings: [{ severity: "blocking", summary: "boom", file: "src/app.ts", line: 7 }],
      summary: "requested changes",
      reviewedAt: "2026-07-05T00:00:00.000Z",
      artifact: { stored: true, id: "rec-1", kind: "code_review_receipt" }
    });
    const human = formatIndependentReviewReceipt(receipt);
    expect(human).toContain("✗ independent review: changes requested");
    expect(human).toContain("• [blocking] boom (src/app.ts:7)");
    expect(human).toContain("artifact: stored code_review_receipt rec-1");
  });
});

// ---- surface routing (/review --independent) ----

function surfaceCapture(): { readonly stdout: { write(v: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return { stdout: { write(v: string): boolean { buffer.push(v); return true; } }, text: () => buffer.join("") };
}

function surfaceHarness(runner?: IndependentReviewRunner): {
  readonly out: ReturnType<typeof surfaceCapture>;
  readonly ctx: PromptWorkflowSlashContext;
  readonly run: (line: string) => Promise<void>;
} {
  const out = surfaceCapture();
  const ctx: PromptWorkflowSlashContext = { pendingTurnInput: undefined };
  const commands = createPromptWorkflowSlashCommands<PromptWorkflowSlashContext>({
    io: { stdout: out.stdout },
    json: false,
    ...(runner !== undefined ? { independentReviewer: runner } : {})
  });
  return {
    out,
    ctx,
    async run(line: string): Promise<void> {
      const command = commands.find((candidate) => candidate.name === "/review");
      await command!.run(line, ctx);
    }
  };
}

describe("/review --independent surface routing", () => {
  it("routes to the injected runner with the flag stripped and prints the verdict without queuing a turn", async () => {
    const seen: Array<{ scope: string; json: boolean }> = [];
    const runner: IndependentReviewRunner = async (req) => {
      seen.push(req);
      return { ok: true, human: "\n  ✓ independent review: pass · fresh-context society delegate\n" };
    };
    const h = surfaceHarness(runner);

    await h.run("/review --independent --uncommitted");

    expect(seen).toEqual([{ scope: "--uncommitted", json: false }]);
    expect(h.ctx.pendingTurnInput).toBeUndefined();
    expect(h.out.text()).toContain("✓ independent review: pass · fresh-context society delegate");
  });

  it("forwards a rubric file separately from the review scope", async () => {
    const seen: Array<{ scope: string; rubric?: string }> = [];
    const runner: IndependentReviewRunner = async (request) => {
      seen.push(request);
      return { ok: true, human: "\n  ✓ independent review: pass\n" };
    };
    const h = surfaceHarness(runner);

    await h.run("/review --independent --rubric criteria.md --uncommitted");

    expect(seen).toEqual([{ scope: "--uncommitted", json: false, rubric: "criteria.md" }]);
    expect(h.ctx.pendingTurnInput).toBeUndefined();
  });

  it("prints the JSON receipt in json mode", async () => {
    const runner: IndependentReviewRunner = async () => ({
      ok: true,
      json: "{\"independentReview\":{\"verdict\":\"fail\"}}\n"
    });
    const h = surfaceHarness(runner);

    await h.run("/review --independent --json");

    expect(h.out.text()).toContain("\"independentReview\"");
    expect(h.ctx.pendingTurnInput).toBeUndefined();
  });

  it("reports honestly when the runner finds no diff", async () => {
    const runner: IndependentReviewRunner = async () => ({ ok: false, reason: "the diff is empty" });
    const h = surfaceHarness(runner);

    await h.run("/review --independent");

    expect(h.out.text()).toContain("--independent: the diff is empty; nothing sent to the reviewer.");
    expect(h.ctx.pendingTurnInput).toBeUndefined();
  });

  it("says that there is no verdict, why, and what the reviewer said", async () => {
    const reason = "the reviewer's answer has no clear verdict";
    const runner: IndependentReviewRunner = async () => ({ ok: false, noVerdict: true, reason, answer: "Looks fine to me." });
    const human = surfaceHarness(runner);
    await human.run("/review --independent");
    expect(human.out.text()).toContain("--independent: no verdict. The reviewer's answer has no clear verdict.");
    expect(human.out.text()).toContain("This is not an approval, and no receipt was stored.");
    expect(human.out.text()).toContain("    Looks fine to me.");
    expect(human.ctx.pendingTurnInput).toBeUndefined();

    const json = surfaceHarness(runner);
    await json.run("/review --independent --json");
    expect(JSON.parse(json.out.text())).toEqual({
      independentReview: { verdict: null, passed: false, reason, answer: "Looks fine to me." }
    });
  });

  it("degrades honestly to a normal queued review when no independent reviewer is wired", async () => {
    const h = surfaceHarness();

    await h.run("/review --independent src/chat");

    const text = h.out.text();
    // f0001 flow-mz-review-cycle: the note used to tell an interactive-chat user to "run /review
    // --independent in interactive chat" — the surface they were already on. No live surface wires the
    // fresh-context reviewer, so the note says that, and the card stops offering the flag as a next step.
    expect(text).not.toContain("in interactive chat");
    expect(text).not.toContain("isn't available on this surface");
    expect(text).toContain("the fresh-context reviewer runs only in the full-screen chat");
    expect(text).toContain("not an independent verdict");
    expect(text).not.toMatch(/after: [^\n]*--independent/);
    // still does something useful: queues the normal review prompt
    expect(text).toContain("workflow queued: /review -> model turn");
    expect(h.ctx.pendingTurnInput).toContain("Review src/chat");
  });

  it("advertises --independent only where a reviewer is wired", async () => {
    const plain = surfaceHarness();
    await plain.run("/review src/chat");
    expect(plain.out.text()).toContain("workflow queued: /review -> model turn");
    expect(plain.out.text()).not.toContain("--independent");

    const wired = surfaceHarness(async () => ({ ok: true, human: "\n  ✓ independent review: pass\n" }));
    await wired.run("/review src/chat");
    expect(wired.out.text()).toMatch(/after: [^\n]*\/review --independent/);
  });

  it("names the flag in the /review summary only where a reviewer is wired", () => {
    const summaryOf = (runner?: IndependentReviewRunner): string =>
      createPromptWorkflowSlashCommands<PromptWorkflowSlashContext>({
        io: { stdout: { write: () => true } },
        json: false,
        ...(runner !== undefined ? { independentReviewer: runner } : {})
      }).find((command) => command.name === "/review")!.summary;
    expect(summaryOf()).not.toContain("--independent");
    expect(summaryOf(async () => ({ ok: false }))).toContain("[--independent]");
  });
});
