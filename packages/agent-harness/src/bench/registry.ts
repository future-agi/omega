// The curated benchmark registry — the "best + diverse" selection from the benchlm.ai catalog
// (https://benchlm.ai/benchmarks, ~250 benchmarks across 10 groups), reduced to the set that
// covers every capability axis the harness agent exercises, with an honest wiring status.
//
// One concern: catalog data + selection rationale. `status: "wired"` means an adapter exists under
// ./adapters/ and the runner can execute it TODAY; `"planned"` is a typed commitment with the
// integration note that unblocks it. The registry is what `agent-harness bench list` prints, and
// what keeps the failure-pattern program pointed at DIVERSE evidence rather than one bench's quirks.

import type { BenchCategory, BenchRequirement } from "./types.js";

export interface BenchRegistryEntry {
  /** Stable id; for wired benches this matches the adapter id. */
  readonly id: string;
  readonly name: string;
  readonly category: BenchCategory;
  readonly status: "wired" | "planned";
  /** What the bench measures, in one line. */
  readonly measures: string;
  /** Why THIS bench earns a slot in the diverse set (what axis it covers that others don't). */
  readonly rationale: string;
  /** Where tasks/scorers come from: in-tree path, vendored copy, or external source to fetch. */
  readonly source: string;
  readonly requires: readonly BenchRequirement[];
  /** For planned benches: the concrete integration note (what to build, what to reuse). */
  readonly integration?: string;
}

export const BENCH_REGISTRY: readonly BenchRegistryEntry[] = [
  // ── wired: adapters exist under ./adapters/ ──────────────────────────────────────────────
  {
    id: "smoke",
    name: "Harness Smoke Suite",
    category: "smoke",
    status: "wired",
    measures: "End-to-end pipeline correctness: agent loop, tools, grading, normalize, scorecard, report.",
    rationale: "Offline + deterministic + zero keys/docker: the proof gate every change runs first.",
    source: "in-repo (adapters/smoke/tasks.ts)",
    requires: []
  },
  {
    id: "tb2",
    name: "Terminal-Bench 2.0",
    category: "agentic",
    status: "wired",
    measures: "Agentic software engineering in real terminal environments (89 containerized tasks).",
    rationale: "The flagship agentic axis; tasks + graders already in-tree; Omega's historical score exists to beat (pass@1 50.6%).",
    source: "in-tree ../terminal-bench-2-1/ (task.toml schema 1.1, reward.txt grader)",
    requires: ["docker", "dataset"]
  },
  {
    id: "coding-local",
    name: "Coding (LiveCodeBench/HumanEval-style, local exec)",
    category: "coding",
    status: "wired",
    measures: "Program synthesis graded by real test execution in the task workspace.",
    rationale: "The fastest honest coding signal: no containers, tests run in the sandboxed workdir.",
    source: "bundled samples + --dataset <jsonl> (schema in adapters/coding/dataset.ts)",
    requires: []
  },
  {
    id: "toolcall",
    name: "Tool-Use (BFCL-style function calling)",
    category: "tool-use",
    status: "wired",
    measures: "Function-calling fidelity: right tool, right arguments, right sequence.",
    rationale: "Isolates the tool-selection organ from environment noise via recording stub tools.",
    source: "bundled samples + --dataset <jsonl> (schema in adapters/toolcall/dataset.ts)",
    requires: []
  },

  // ── planned: typed commitments with the unblock note ─────────────────────────────────────
  {
    id: "gaia",
    name: "GAIA",
    category: "agentic",
    status: "planned",
    measures: "Real-world assistant tasks with tool use (466 tasks, 3 levels).",
    rationale: "Assistant-style agentic axis (web+files+reasoning) vs TB2's terminal axis.",
    source: "../Agentic_Benchmarking_For_GAIA/ (question_scorer in evaluate_gaia.py; dataset via HF)",
    requires: ["network", "dataset"],
    integration: "Port question_scorer normalization to TS (exact-match with GAIA number/list rules); feed questions as AgentTaskInput with web tools on."
  },
  {
    id: "swe-bench-verified",
    name: "SWE-bench Verified",
    category: "coding",
    status: "planned",
    measures: "Real GitHub issue resolution on 500 human-verified instances.",
    rationale: "Repo-scale coding (navigate + edit + regression-test) vs coding-local's single-file synthesis.",
    source: "external (princeton-nlp/SWE-bench_Verified via HF; per-instance docker images)",
    requires: ["docker", "network", "dataset"],
    integration: "Reuse the tb2 container-exec pattern per instance image; grade with the official test patch."
  },
  {
    id: "tau2",
    name: "τ²-bench",
    category: "tool-use",
    status: "planned",
    measures: "Multi-turn tool workflows with a simulated user (airline/retail/telecom).",
    rationale: "CONVERSATIONAL tool use (user simulation + policy compliance) vs toolcall's single-shot fidelity.",
    source: "vendored omega/bench-headtohead/tau-bench (python)",
    requires: ["dataset", "model-grader"],
    integration: "Either drive the vendored python env via a subprocess bridge, or port the domain envs' tool schemas + reward checks to TS."
  },
  {
    id: "browsecomp",
    name: "BrowseComp",
    category: "web",
    status: "planned",
    measures: "Web-browsing agents answering hard-to-find research questions.",
    rationale: "The browsing/research axis — exercises web tools + foraging organ that no other slot covers.",
    source: "external (OpenAI simple-evals dataset)",
    requires: ["network", "dataset"],
    integration: "Answers are exact-match-checkable; needs the browser/web-search extraTools wired into the profile."
  },
  {
    id: "osworld",
    name: "OSWorld-Verified",
    category: "gui",
    status: "planned",
    measures: "Desktop GUI task completion in real OS environments.",
    rationale: "GUI grounding/control axis — the embodiment surface benchmarks above never touch.",
    source: "external (xlang-ai/OSWorld; VM images)",
    requires: ["docker", "network", "dataset"],
    integration: "Heavy: needs the VNC/CDP embodiment stack as agent tools, with the browser take-over tools registered as extraTools."
  },
  {
    id: "mcpmark",
    name: "MCPMark-Verified",
    category: "tool-use",
    status: "planned",
    measures: "MCP tool-use across five real server environments.",
    rationale: "Omega ships an MCP registry (mcp-registry.ts) — this scores that exact surface.",
    source: "external (mcpmark dataset + MCP servers)",
    requires: ["network", "dataset"],
    integration: "connectAndRegisterMcpServer(...) already exists in core; adapter binds task-specified servers as extraTools."
  },
  {
    id: "arc-agi-2",
    name: "ARC-AGI-2",
    category: "reasoning",
    status: "planned",
    measures: "Visual abstract reasoning puzzles (novel-skill acquisition).",
    rationale: "Pure fluid-reasoning axis; also the RSI track's historical benchmark — a shared yardstick.",
    source: "external (arcprize.org public tasks JSON)",
    requires: ["dataset"],
    integration: "Grid tasks as JSON in the goal; exact-match grader on the predicted output grid."
  },
  {
    id: "gpqa-diamond",
    name: "GPQA Diamond",
    category: "knowledge",
    status: "planned",
    measures: "Graduate-level science questions (198 expert-checked).",
    rationale: "Knowledge ceiling axis, tool-free — separates model capability from harness value-add.",
    source: "external (idavidrein/gpqa via HF; gated)",
    requires: ["dataset"],
    integration: "MCQ exact-match; run with tools OFF (lean profile) as the model-baseline anchor."
  },
  {
    id: "aime-2025",
    name: "AIME 2025",
    category: "math",
    status: "planned",
    measures: "Competition math (30 problems, integer answers).",
    rationale: "Math axis with trivially honest grading (integer exact-match).",
    source: "external (public problem set)",
    requires: ["dataset"],
    integration: "Integer exact-match grader; compare tools-on (python execution) vs tools-off profiles."
  },
  {
    id: "ifeval",
    name: "IFEval",
    category: "instruction",
    status: "planned",
    measures: "Verifiable instruction-following constraints (500+ prompts).",
    rationale: "Instruction-compliance axis; graders are pure functions (word counts, formats) — cheap + honest.",
    source: "external (google/IFEval via HF)",
    requires: ["dataset"],
    integration: "Port the ~25 verifiable-constraint checkers to TS (each is a small pure predicate)."
  },
  {
    id: "longbench-v2",
    name: "LongBench v2",
    category: "long-context",
    status: "planned",
    measures: "Long-context understanding (8k–2M words, MCQ).",
    rationale: "Directly stresses the context-manager organ (assemble/compact/fresh-start) — the ablation target.",
    source: "external (THUDM/LongBench-v2 via HF)",
    requires: ["dataset"],
    integration: "MCQ exact-match; the interesting readout is full-vs-no-contextManager profiles."
  }
];

/** Registry lookup by id (undefined when absent — caller decides how to fail). */
export function findBenchEntry(id: string): BenchRegistryEntry | undefined {
  return BENCH_REGISTRY.find((entry) => entry.id === id);
}

/** The wired subset (what `bench run` accepts today). */
export function wiredBenches(): readonly BenchRegistryEntry[] {
  return BENCH_REGISTRY.filter((entry) => entry.status === "wired");
}

/**
 * Why `bench run <id>` cannot run a bench, in neutral words. A `planned` bench has no adapter in
 * this release; any other id is not in the registry.
 */
export function benchNotWiredMessage(benchId: string): string {
  return findBenchEntry(benchId)?.status === "planned"
    ? `No adapter wired for bench "${benchId}": it is planned, and no adapter for it ships in this release, so it cannot run. \`agent-harness bench list\` marks the wired benches.`
    : `No adapter wired for bench "${benchId}": no bench has that id. \`agent-harness bench list\` lists the wired and planned benches.`;
}

/** What `agent-harness bench list` prints under its rows: what `wired` and `planned` mean, with the counts. */
export function benchListStatusNote(): string {
  const planned = BENCH_REGISTRY.filter((entry) => entry.status === "planned").length;
  return `\n${wiredBenches().length} wired: \`bench run <id>\` runs them. ${planned} planned: each is listed with its integration note, no adapter for it ships in this release, and \`bench run\` refuses it.\n`;
}
