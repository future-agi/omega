// The `omega eval` and `omega release` transcripts of the Evals and releases troubleshooting page.
// Each case runs the built CLI in a fresh temporary directory with the keyless echo model. Trace and
// release ids are replaced by placeholders. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { OpsSession } from "../../../../deploy/memory-operations/ops-session.ts";

const CLI = resolve("packages/cli/dist/index.js");
const HERE = "examples/docs/help/troubleshooting/hl2/evals";
const EVAL = "eval --spec summarizer.agent.json --suite";

const suite = (cases: unknown[], judges?: unknown[]) =>
  JSON.stringify({ id: "gate", name: "Gate", ...(judges ? { judges } : {}), cases }, null, 2);
const input = "Ticket 4411: CSV export in Reports fails with error 500.";

/** Suites written into the directory before the case runs. */
export const SUITES: Readonly<Record<string, string>> = {
  "unknown-kind.eval.json": suite([{ id: "a", input, judges: [{ kind: "output.fuzzy" }] }]),
  "bad-mode.eval.json": suite([
    { id: "a", input, judges: [{ kind: "tool.sequence", params: { names: ["lookup"], mode: "Exact" } }] }
  ]),
  "no-cases.eval.json": suite([]),
  "missing-param.eval.json": suite([{ id: "a", input, judges: [{ kind: "output.exact" }] }]),
  "no-judges.eval.json": suite([{ id: "a", input, expectContains: "a word the reply never has" }]),
  // The reply says "error 500"; the judge asks for "HTTP 500".
  "wrong-wording.eval.json": suite([
    { id: "keeps-the-error", input, judges: [{ kind: "output.contains", params: { all: ["HTTP 500"] } }] }
  ])
};

/** The summarizer spec with a tool that nothing registers. */
const TOOLED = JSON.stringify({ id: "ticket-summarizer", name: "Ticket summarizer", instructions: "Summarize.", model: "echo", tools: ["search_docs"] });

/** Each case: `omega` argument lines, and whether each is shown. `<releaseId>` is the new release. */
export const CASES: Readonly<Record<string, readonly (readonly [args: string, shown: boolean])[]>> = {
  "unknown-kind": [[`${EVAL} unknown-kind.eval.json`, true]],
  "bad-mode": [[`${EVAL} bad-mode.eval.json`, true]],
  "no-cases": [[`${EVAL} no-cases.eval.json`, true]],
  "missing-param": [[`${EVAL} missing-param.eval.json`, true]],
  "checks-nothing": [[`${EVAL} no-judges.eval.json`, true]],
  "case-fails": [[`${EVAL} wrong-wording.eval.json`, true]],
  "fix-judges": [[`${EVAL} summarizer.eval.json`, true]],
  "blocked-contract": [
    ["eval --spec tooled.agent.json --suite summarizer.eval.json", true],
    ["contract --spec tooled.agent.json", true]
  ],
  "release-review": [["release create --spec summarizer.agent.json --policy release", true]],
  "release-promote": [
    ["release create --spec summarizer.agent.json --policy release", false],
    ["release promote <releaseId>", true]
  ]
};

const MASK: readonly [RegExp, string][] = [
  [/\btrace_[0-9a-f-]{36}\b/g, "<trace>"],
  [/\brel_[0-9a-f]{16}\b/g, "<release>"],
  [/\bcontract_[0-9a-f]{12}\b/g, "<contract>"],
  [/^Fingerprint: .*$/gm, "Fingerprint: <sha256>"]
];

export function main(name = "unknown-kind"): { transcript: string; statuses: number[] } {
  const steps = CASES[name];
  if (steps === undefined) throw new Error(`Unknown case ${name}; known: ${Object.keys(CASES).join(", ")}`);
  const dir = mkdtempSync(join(tmpdir(), "omega-hl2-evals-"));
  const lines: string[] = [];
  const statuses: number[] = [];
  let releaseId = "";
  try {
    for (const file of ["summarizer.agent.json", "summarizer.eval.json"]) copyFileSync(join(HERE, file), join(dir, file));
    for (const [file, text] of Object.entries(SUITES)) writeFileSync(join(dir, file), text);
    writeFileSync(join(dir, "tooled.agent.json"), TOOLED);
    for (const [line, shown] of steps) {
      const args = line.split(" ").map((arg) => (arg === "<releaseId>" ? releaseId : arg));
      const run = spawnSync(process.execPath, [CLI, ...args], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1", NO_COLOR: "1" }
      });
      releaseId ||= /^Release: (rel_\S+)$/m.exec(run.stdout)?.[1] ?? "";
      statuses.push(run.status ?? 1);
      if (!shown) continue;
      let printed = `${run.stdout}${run.stderr}`.trimEnd();
      if (line.startsWith("release create")) {
        // An excerpt: the status and the required gates. The page says the output is shown in part.
        const kept = printed.split("\n").filter((text) => /^(Omega release:|- REQUIRED)/.test(text));
        printed = kept.join("\n");
      }
      for (const [pattern, placeholder] of MASK) printed = printed.replace(pattern, placeholder);
      if (lines.length > 0) lines.push("");
      lines.push(`$ omega ${line}`, printed);
      if (run.status !== 0) lines.push(`(exit status ${run.status})`);
    }
    return { transcript: lines.join("\n"), statuses };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The fix for a release that exits 0 but is not ready: read `release.status` from `--json`. */
export const READ_STATUS = [
  "omega release create --spec summarizer.agent.json --policy release --json > release.json",
  "node -p 'require(\"./release.json\").release.status'"
] as const;

export function releaseStatus(): { transcript: string; statuses: number[] } {
  const session = new OpsSession();
  try {
    copyFileSync(join(HERE, "summarizer.agent.json"), join(session.dir, "summarizer.agent.json"));
    for (const command of READ_STATUS) session.sh(command);
    return { transcript: session.transcript, statuses: session.runs.map((run) => run.status) };
  } finally {
    session.dispose();
  }
}

/** The fix for a case that fails without saying why: read each failed judge's reason from `--json`. */
export const READ_REASONS = [
  "omega eval --spec summarizer.agent.json --suite wrong-wording.eval.json --json > result.json",
  "node -e 'const c = require(\"./result.json\").cases[0]; console.log(c.output); " +
    "for (const j of c.judges) if (!j.passed) console.log(j.kind + \": \" + j.reason)'"
] as const;

export function failedReasons(): { transcript: string; statuses: number[] } {
  const session = new OpsSession();
  try {
    copyFileSync(join(HERE, "summarizer.agent.json"), join(session.dir, "summarizer.agent.json"));
    writeFileSync(join(session.dir, "wrong-wording.eval.json"), SUITES["wrong-wording.eval.json"]!);
    for (const command of READ_REASONS) session.sh(command);
    return { transcript: session.transcript, statuses: session.runs.map((run) => run.status) };
  } finally {
    session.dispose();
  }
}

const SESSIONS: Readonly<Record<string, () => { transcript: string; statuses: number[] }>> = {
  "read-status": releaseStatus,
  "read-reasons": failedReasons
};

if (process.argv[1] === import.meta.filename) {
  const name = process.argv[2] ?? "unknown-kind";
  console.log((SESSIONS[name] ?? (() => main(name)))().transcript);
}
