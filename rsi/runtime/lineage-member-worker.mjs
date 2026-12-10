#!/usr/bin/env node
// lineage-member-worker - stable member-turn ABI for branch/worktree organs.
//
// The parent society owns task routing, candidate queues, mesh persistence, and
// certification. This worker runs exactly one member turn from its own worktree
// and returns structured suggestions on stdout.

import { readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  LINEAGE_EXECUTION_PROTOCOL,
  LINEAGE_MEMBER_RESULT_PREFIX,
} from "../components/lineage-execution.mjs";
import {
  buildDelegateDiscipline,
  delegateMissingArtifactFeedback,
  renderDelegateDisciplinePrompt,
} from "../components/delegate-discipline.mjs";
import { renderArcTrainFeedback } from "../components/arc-train-feedback.mjs";
import { resolveOmegaCoreDist } from "../components/runtime-paths.mjs";
import { hardenRsiEntryPoint } from "./harden-process.mjs";
import { createMemberContextManager } from "../components/member-context-manager.mjs";
import { createPyKernel } from "./py-kernel.mjs";
import { resolveVertexCredentials, resolveVertexProject } from "./omega-org/provider-runtime.mjs";

const THIS_FILE = fileURLToPath(import.meta.url);
const RUNS = dirname(THIS_FILE);
const SOURCE_ROOT = resolve(RUNS, "../..");
function inferCoreRoot(sourceRoot) {
  const marker = sep + "omega_ctx" + sep;
  const idx = String(sourceRoot || "").indexOf(marker);
  return idx > 0 ? String(sourceRoot).slice(0, idx) : dirname(sourceRoot);
}
function inferLiveRepo(sourceRoot) {
  if (process.env.OMEGA_LIVE_REPO) return process.env.OMEGA_LIVE_REPO;
  const marker = sep + "omega_ctx" + sep;
  if (!String(sourceRoot || "").includes(marker)) return sourceRoot;
  try {
    const active = JSON.parse(readFileSync(resolve(inferCoreRoot(sourceRoot), "omega_ctx/rsi-git/active-matrix.json"), "utf8"));
    if (active && active.sourceRepo) return active.sourceRepo;
  } catch {}
  return sourceRoot;
}
const LIVE_REPO = inferLiveRepo(SOURCE_ROOT);
const CORE_ROOT = process.env.OMEGA_CORE_ROOT || inferCoreRoot(LIVE_REPO);
const CTX = process.env.OMEGA_CTX || resolve(CORE_ROOT, "omega_ctx");
const CORE = resolveOmegaCoreDist({ env: process.env, liveRepo: LIVE_REPO, coreRoot: CORE_ROOT });
const PY = process.env.OMEGA_PYTHON || "python3";
const SANDBOX = readFileSync(process.env.OMEGA_SANDBOX_PREAMBLE || resolve(CTX, "sandbox_preamble.py"), "utf8");
const ARC_EXEC_MS = Math.max(1000, Number(process.env.OMEGA_ARC_EXEC_MS || 20000));
const ARC_PRIMARY_SOFT_MS = Math.max(5000, Number(process.env.OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_MS || 45000));
const ARC_FINALIZER_SOFT_MS = Math.max(5000, Number(process.env.OMEGA_LINEAGE_MEMBER_ARC_FINALIZER_MS || 45000));
const MODEL = "vertex:gemini-3.5-flash";

function extractContent(o) {
  if (!o) return "";
  if (typeof o === "string") return o;
  if (typeof o.content === "string") return o.content;
  if (Array.isArray(o.content)) return o.content.map((x) => typeof x === "string" ? x : (x && (x.text || x.content)) || "").join("\n");
  if (Array.isArray(o.messages)) {
    return o.messages.map((m) => {
      const c = m && m.content;
      if (typeof c === "string") return c;
      if (Array.isArray(c)) return c.map((x) => typeof x === "string" ? x : (x && (x.text || x.content)) || "").join("\n");
      return "";
    }).filter(Boolean).join("\n");
  }
  try { return JSON.stringify(o); } catch { return String(o); }
}

const extractCode = (t) => {
  const str = String(t || "");
  const regex = /```(?:python|py)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = regex.exec(str)) !== null) {
    if (/def\s+solve\s*\(/.test(match[1])) return match[1].trim();
  }
  return /def\s+solve\s*\(/.test(str) ? str.trim() : "";
};

function extractSolveProgram(t) {
  const raw = extractCode(t);
  if (!raw) return "";
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const solveAt = lines.findIndex((l) => /^\s*def\s+solve\s*\(/.test(l));
  if (solveAt < 0) return raw.trim();
  const baseIndent = (lines[solveAt].match(/^\s*/) || [""])[0].length;
  let end = lines.length;
  for (let i = solveAt + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = (line.match(/^\s*/) || [""])[0].length;
    if (indent <= baseIndent && !/^\s*(#|@|def\s+|class\s+)/.test(line)) { end = i; break; }
  }
  return lines.slice(0, end).join("\n").trim();
}

function extractAnswer(t) {
  const s = String(t || "").trim();
  const m = s.match(/FINAL ANSWER:\s*(.+)/i);
  if (m) return m[1].trim().split("\n")[0].trim();
  const lines = s.split("\n").map((x) => x.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 500) : "";
}

function extractPatch(t) {
  const m = String(t || "").match(/```(?:diff|patch)?\s*([\s\S]*?)```/);
  const c = m ? m[1] : String(t || "");
  return /diff --git|^---\s|^\+\+\+\s|@@ /m.test(c) ? c.trim() : "";
}

function withSoftTimeout(promise, ms, label) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + " timed out after " + ms + "ms")), ms); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function shouldForceProfileFinalizer(input = {}) {
  if (!input.enabled) return false;
  if (input.hasReadyCandidate) return false;
  if (input.requiresReadyCandidate) return true;
  return !input.hasCandidate;
}

function buildArcFinalizerPrompt({ prompt, captured }) {
  const taskText = String(prompt || "").slice(0, 100000);
  const prior = String(captured || "").slice(-4000);
  return [
    "The ARC lineage turn ended without any candidate.",
    "Return exactly one complete Python program containing def solve(grid).",
    "Do not explain. Do not call tools. Do not omit the solve function.",
    "It is acceptable if the solver is imperfect; the parent oracle will grade it and learn from the failure.",
    "",
    "ARC TASK:",
    taskText,
    prior ? "\nPREVIOUS MEMBER OUTPUT:\n" + prior : "",
  ].filter(Boolean).join("\n");
}

function fallbackArcSolveProgram() {
  return [
    "def solve(grid):",
    "    return [row[:] for row in grid]",
  ].join("\n");
}

function resultLine(result) {
  process.stdout.write(LINEAGE_MEMBER_RESULT_PREFIX + JSON.stringify(result) + "\n");
}

function scheduleWorkerExit(code = 0) {
  if (process.env.OMEGA_LINEAGE_MEMBER_FORCE_EXIT === "0") return;
  setTimeout(() => process.exit(code), 25);
}

function readPayloadPath(argv) {
  const idx = argv.indexOf("--payload");
  return idx >= 0 ? argv[idx + 1] : argv[0];
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[lineage-member-worker-selftest] FAIL " + name); } };
  ok("extract solve", /def solve/.test(extractSolveProgram("```python\ndef solve(grid):\n    return grid\n```")));
  ok("extract patch", extractPatch("```diff\n--- a/x\n+++ b/x\n@@\n-a\n+b\n```").includes("@@"));
  ok("answer", extractAnswer("FINAL ANSWER: 42") === "42");
  ok("force finalizer enabled", shouldForceProfileFinalizer({ enabled: true, requiresReadyCandidate: true }) === true);
  ok("force finalizer continues for non-ready candidate", shouldForceProfileFinalizer({ enabled: true, hasCandidate: true, requiresReadyCandidate: true, hasReadyCandidate: false }) === true);
  ok("force finalizer skipped with ready candidate", shouldForceProfileFinalizer({ enabled: true, hasCandidate: true, requiresReadyCandidate: true, hasReadyCandidate: true }) === false);
  ok("force finalizer prompt", buildArcFinalizerPrompt({ prompt: "task", captured: "none" }).includes("def solve(grid)"));
  ok("fallback arc solve", /def solve/.test(fallbackArcSolveProgram()));
  console.log("[lineage-member-worker-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

// P-POLL ruling 51: freeze the built-in prototypes before reading the payload (OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
await hardenRsiEntryPoint({ coreDist: CORE, entry: "lineage-member-worker" });
if (process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
} else {
  const payloadPath = readPayloadPath(process.argv.slice(2));
  if (!payloadPath) {
    resultLine({ ok: false, protocol: LINEAGE_EXECUTION_PROTOCOL, error: "missing payload path" });
    process.exitCode = 2;
  } else {
    await main(payloadPath);
  }
}

async function makeProvider() {
  if (process.env.OMEGA_LINEAGE_MEMBER_SMOKE === "1") {
    return {
      id: MODEL,
      supports: ["text"],
      async generate() {
        return { content: "```python\ndef solve(grid):\n    return [row[:] for row in grid]\n```", toolCalls: [] };
      },
    };
  }
  const { serviceAccount } = resolveVertexCredentials({ env: process.env });
  const project = resolveVertexProject({ env: process.env, serviceAccount });
  const { createHAGeminiProvider } = await import("./ha-gemini-provider.mjs");
  let provider = createHAGeminiProvider({ serviceAccount, project, location: "global", model: "gemini-3.5-flash" });
  if (process.env.OMEGA_ORG_NO_STREAM === "1" && provider && typeof provider.stream === "function") {
    provider = { ...provider, stream: undefined };
  }
  return provider;
}

async function main(payloadPath) {
  let kernel = null;
  const candidates = [];
  const mesh = [];
  let lastArcSolve = null;
  let arcRunPythonRuns = 0;
  let arcSolveSeen = 0;
  let arcTrainPassingCandidates = 0;
  let captured = "";
  try {
    const payload = JSON.parse(readFileSync(payloadPath, "utf8"));
    if (payload.protocol && payload.protocol !== LINEAGE_EXECUTION_PROTOCOL) {
      throw new Error("unsupported protocol " + payload.protocol);
    }

    const core = await import(CORE);
    const { runAgent, tool } = core;
    const provider = await makeProvider();
    kernel = createPyKernel(PY, SANDBOX);
    const memberName = String(payload.memberName || "member");
    const task = payload.task || {};
    const benchmark = String(payload.benchmark || task.benchmark || "");
    const lineageAgentId = payload.lineage && payload.lineage.agentId ? String(payload.lineage.agentId) : "";

    async function maybeCaptureArcSolve(src, source) {
      if (benchmark !== "arc") return null;
      const code = extractSolveProgram(src);
      if (!code || !/def\s+solve\s*\(/.test(code)) return null;
      lastArcSolve = code;
      const train = Array.isArray(task.train) ? task.train : [];
      if (!train.length) {
        const c = { by: memberName + ":" + source, code, note: "lineage-worker", lineageAgentId };
        candidates.push(c);
        return { candidateQueued: true, candidateCount: candidates.length, trainPass: null };
      }
      const check = [
        "import json, copy",
        "__omega_inputs = json.loads(" + JSON.stringify(JSON.stringify(train.map((p) => p.input))) + ")",
        "__omega_outputs = []",
        "for __omega_grid in __omega_inputs:",
        "    __omega_outputs.append(solve(copy.deepcopy(__omega_grid)))",
        "print('__OMEGA_ARC_OUTPUTS__' + json.dumps(__omega_outputs, separators=(',', ':')))",
      ].join("\n");
      const r = await kernel.run(check, ARC_EXEC_MS);
      const out = String((r && r.stdout) || "");
      const marker = "__OMEGA_ARC_OUTPUTS__";
      let produced = null;
      const idx = out.lastIndexOf(marker);
      if (idx >= 0) {
        try { produced = JSON.parse(out.slice(idx + marker.length).trim().split(/\r?\n/)[0]); } catch {}
      }
      const trainPass = Array.isArray(produced) && train.every((p, i) => JSON.stringify(produced[i]) === JSON.stringify(p.output));
      if (trainPass) {
        arcTrainPassingCandidates += 1;
        const c = { by: memberName + ":" + source, code, note: "lineage-worker-auto-train-pass", lineageAgentId, arcTrainPass: true };
        candidates.push(c);
      }
      return {
        candidateQueued: trainPass,
        candidateCount: candidates.length,
        trainPass,
        arcTrainFeedback: produced && !trainPass ? renderArcTrainFeedback(task, produced) : undefined,
        arcCheckError: r && r.error ? String(r.error).slice(0, 240) : undefined,
      };
    }

    const runPython = tool({
      name: "run_python",
      description: "Execute Python in a persistent sandbox for this member turn. For ARC, define a complete def solve(grid), self-check it on all train pairs, then call propose_solution.",
      inputSchema: { code: "string" },
      execute: async ({ code }) => {
        const src = extractCode(code) || String(code || "");
        const r = await kernel.run(src, benchmark === "arc" ? ARC_EXEC_MS : Math.max(ARC_EXEC_MS, Number(process.env.OMEGA_ORG_PY_MS || 90000)));
        const out = r && r.error ? { error: String(r.error).slice(0, 2000) } : { stdout: String((r && r.stdout) || "").slice(0, 6000) };
        if (benchmark === "arc") {
          arcRunPythonRuns += 1;
          const cap = await maybeCaptureArcSolve(src, "lineage-run_python");
          if (cap) {
            arcSolveSeen += 1;
            Object.assign(out, cap);
          }
          else {
            out.arcNoSolveProgram = true;
            out.requiredNextAction = delegateMissingArtifactFeedback({
              benchmark,
              role: memberName,
              runs: arcRunPythonRuns,
              solveSeen: arcSolveSeen,
              candidateCount: candidates.length,
              trainPairCount: Array.isArray(task.train) ? task.train.length : 0,
            });
          }
        }
        return out;
      },
    });

    const proposeSolution = tool({
      name: "propose_solution",
      description: "Return your best candidate to the parent society. ARC uses code=complete def solve(grid); short-answer tasks use answer; SWE/TB2 can use patch.",
      inputSchema: { code: "string", answer: "string", patch: "string", note: "string" },
      execute: async ({ code, answer, patch, note }) => {
        const noteS = String(note || "lineage-worker").slice(0, 200);
        const solve = extractSolveProgram(code || "");
        if (benchmark === "arc" && solve) {
          const cap = await maybeCaptureArcSolve(solve, "lineage-propose");
          if (!(cap && cap.trainPass)) {
            candidates.push({
              by: memberName + ":lineage-propose",
              code: solve,
              note: noteS,
              lineageAgentId,
              arcTrainPass: false,
              arcTrainFeedback: cap && cap.arcTrainFeedback,
            });
          }
        } else if ((benchmark === "swe" || benchmark === "tb2") && patch) {
          candidates.push({ by: memberName + ":lineage-propose", patch: String(patch), note: noteS, lineageAgentId });
        } else if (answer != null && String(answer).trim()) {
          candidates.push({ by: memberName + ":lineage-propose", answer: String(answer).trim(), note: noteS, lineageAgentId });
        } else if (patch != null && String(patch).trim()) {
          candidates.push({ by: memberName + ":lineage-propose", patch: String(patch), note: noteS, lineageAgentId });
        } else if (solve) {
          candidates.push({ by: memberName + ":lineage-propose", code: solve, note: noteS, lineageAgentId });
        } else {
          return { accepted: false, reason: "provide code, answer, or patch" };
        }
        return { accepted: true, candidateCount: candidates.length };
      },
    });

    const postToMesh = tool({
      name: "post_to_mesh",
      description: "Post a short finding to the parent society mesh.",
      inputSchema: { target: "string", message: "string" },
      execute: async ({ target, message }) => {
        mesh.push({ from: memberName, target: String(target || "all"), message: String(message || "").slice(0, 1000), lineageAgentId });
        return { ok: true, delivered: true };
      },
    });

    const lineageText = lineageAgentId ? "\nLINEAGE: agentId=" + lineageAgentId + " variant=" + String((payload.lineage && payload.lineage.variant) || "") : "";
    const arcLine = benchmark === "arc"
      ? renderDelegateDisciplinePrompt(buildDelegateDiscipline({
          benchmark,
          role: memberName,
          candidateCount: candidates.length,
          trainPairCount: Array.isArray(task.train) ? task.train.length : 0,
        }), { maxChars: Number(process.env.OMEGA_LINEAGE_MEMBER_ARC_DISCIPLINE_CHARS || 1400) })
      : "";
    const instructions = [
      String(payload.instructions || "You are a member of Omega's society. Do real work and return a candidate or finding."),
      lineageText,
      arcLine,
      "You are running inside your lineage worktree. Use tools; do not only narrate. The parent society will certify any candidate you return.",
    ].filter(Boolean).join("\n");
    const prompt = String(payload.prompt || payload.objective || "").slice(0, 120000);
    const requestedMaxTurns = Math.max(1, Number(payload.maxTurns || 2));
    const primaryMaxTurns = benchmark === "arc"
      ? Math.min(requestedMaxTurns, Math.max(1, Number(process.env.OMEGA_LINEAGE_MEMBER_ARC_PRIMARY_TURNS || 1)))
      : requestedMaxTurns;
    // Dynamic working memory for the LINEAGE lane too — otherwise these members re-accumulate the
    // measured context rot with zero compaction while the local-member lane is managed, confounding
    // any managed/unmanaged genome-fitness comparison. Fresh instance per run; null → spread {}.
    const _lineageCtxMgr = createMemberContextManager({
      core, provider, benchmark, taskId: (task && task.id) || "", member: "lineage:" + memberName, env: process.env,
      ledgerFile: process.env.OMEGA_BRAIN_DIR ? resolve(process.env.OMEGA_BRAIN_DIR, "context-events.jsonl") : "",
    });
    try {
      const primaryRun = runAgent(
        { name: memberName, instructions, model: MODEL, tools: [runPython, proposeSolution, postToMesh] },
        prompt,
        { providers: [provider], maxTurns: primaryMaxTurns, ...(_lineageCtxMgr ? { contextManager: _lineageCtxMgr } : {}) }
      );
      primaryRun.catch(() => {});
      const out = benchmark === "arc" ? await withSoftTimeout(primaryRun, ARC_PRIMARY_SOFT_MS, "lineage primary") : await primaryRun;
      captured = extractContent(out);
    } catch (e) {
      captured = "[lineage worker primary ended: " + String(e && e.message ? e.message : e).slice(0, 300) + "]";
      if (benchmark === "arc") {
        mesh.push({ from: memberName, target: "lead", message: captured, lineageAgentId });
      } else {
        throw e;
      }
    }
    const profileFinalizerEnabled = benchmark === "arc" && process.env.OMEGA_LINEAGE_MEMBER_FORCE_FINALIZE !== "0";
    if (shouldForceProfileFinalizer({
      enabled: profileFinalizerEnabled,
      hasCandidate: candidates.length > 0,
      requiresReadyCandidate: benchmark === "arc",
      hasReadyCandidate: arcTrainPassingCandidates > 0,
    })) {
      try {
        const finalizerRun = runAgent(
          {
            name: memberName + "-arc-finalizer",
            instructions: "You synthesize one gradeable ARC candidate. Return only Python code with def solve(grid).",
            model: MODEL,
            tools: [],
          },
          buildArcFinalizerPrompt({ prompt, captured }),
          { providers: [provider], maxTurns: 1 }
        );
        finalizerRun.catch(() => {});
        const finalizerOut = await withSoftTimeout(finalizerRun, ARC_FINALIZER_SOFT_MS, "lineage arc finalizer");
        const finalizerText = extractContent(finalizerOut);
        const finalizerSolve = extractSolveProgram(finalizerText);
        if (finalizerText) {
          captured = [captured, "\n\n[lineage arc finalizer]\n", finalizerText].join("");
        }
        if (finalizerSolve) {
          const cap = await maybeCaptureArcSolve(finalizerSolve, "lineage-forced-finalizer");
          if (!(cap && cap.trainPass)) {
            candidates.push({
              by: memberName + ":lineage-forced-finalizer",
              code: finalizerSolve,
              note: "lineage-worker-forced-finalizer",
              lineageAgentId,
              arcTrainPass: false,
              arcTrainFeedback: cap && cap.arcTrainFeedback,
            });
          }
        } else {
          mesh.push({ from: memberName, target: "lead", message: "ARC lineage finalizer still produced no def solve(grid).", lineageAgentId });
        }
      } catch (e) {
        const msg = "ARC lineage finalizer ended: " + String(e && e.message ? e.message : e).slice(0, 300);
        captured = [captured, "\n\n[lineage arc finalizer]\n", msg].join("");
        mesh.push({ from: memberName, target: "lead", message: msg, lineageAgentId });
      }
    }
    if (!candidates.length && benchmark === "arc" && lastArcSolve) {
      candidates.push({ by: memberName + ":lineage-best-effort", code: lastArcSolve, note: "lineage-worker-best-effort", lineageAgentId });
    }
    if (!candidates.length) {
      const solve = benchmark === "arc" ? extractSolveProgram(captured) : "";
      const patch = (benchmark === "swe" || benchmark === "tb2") ? extractPatch(captured) : "";
      const answer = !solve && !patch && benchmark !== "arc" ? extractAnswer(captured) : "";
      if (solve) candidates.push({ by: memberName + ":lineage-salvage", code: solve, note: "lineage-worker-salvage", lineageAgentId });
      else if (patch) candidates.push({ by: memberName + ":lineage-salvage", patch, note: "lineage-worker-salvage", lineageAgentId });
      else if (answer) candidates.push({ by: memberName + ":lineage-salvage", answer, note: "lineage-worker-salvage", lineageAgentId });
    }
    if (!candidates.length && benchmark === "arc") {
      candidates.push({ by: memberName + ":lineage-timeout-baseline", code: fallbackArcSolveProgram(), note: "lineage-worker-timeout-baseline", lineageAgentId });
    }

    resultLine({
      ok: true,
      protocol: LINEAGE_EXECUTION_PROTOCOL,
      memberName,
      lineageAgentId,
      captured: captured.slice(-4000),
      candidates,
      mesh,
    });
    scheduleWorkerExit(0);
  } catch (e) {
    resultLine({
      ok: false,
      protocol: LINEAGE_EXECUTION_PROTOCOL,
      error: String(e && e.message ? e.message : e).slice(0, 1000),
      captured: String(captured || "").slice(-2000),
      candidates,
      mesh,
    });
    process.exitCode = 1;
    scheduleWorkerExit(1);
  } finally {
    try { kernel && kernel.dispose(); } catch {}
  }
}
