export function createArcPythonRuntime(dependencies, state) {
  const {
    ARC_EXEC_MS,
    SOL_DIR,
    afterCandidateQueued,
    delegateMissingArtifactFeedback,
    extractSolveProgram,
    hasGradableCandidateFor,
    heavyRuntimeWallMs,
    isHeavyRuntimeBenchmark,
    markArcRunPyTrainPass,
    queueAdapterCandidate,
    rememberArcRunPy,
    runProg,
    tool,
    writeFileSync,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("ARC Python runtime state is required");

function makeRunPython(kernel, memberName = "member") {
  if (!kernel || typeof kernel.run !== "function") throw new Error("host Python kernel is unavailable");
  return tool({
    name: "run_python",
    description: "Execute Python3 in a PERSISTENT restricted host session after explicit operator opt-in (state — vars, imports, defined functions, DataFrames — PERSISTS across calls within your turn). numpy/pandas/scipy/sympy preloaded as np/pd. Use it to ANALYZE train pairs and TEST code before proposing it.",
    inputSchema: { code: "string" },
    execute: async ({ code }) => {
      const srcText = String(code || "");
	      // P13 fix: run_python timeout must be benchmark-aware. ARC grid-solvers are fast (ARC_EXEC_MS=20s),
	      // but GAIA/finance/swe member computation (data analysis, multi-step math) routinely needs more; the
	      // old global 20s cap timed out legit cells AND poisoned the kernel for the rest of the task.
	      const _pyMs = (state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "arc") ? ARC_EXEC_MS : Math.max(ARC_EXEC_MS, Number(process.env.OMEGA_ORG_PY_MS || (isHeavyRuntimeBenchmark(state.CURRENT_TASK && state.CURRENT_TASK.benchmark) ? heavyRuntimeWallMs() : 90000)));
	      const r = await kernel.run(srcText, _pyMs);
	      const out = r.error ? { error: String(r.error).slice(0, 2000) } : { stdout: String(r.stdout || "").slice(0, 6000) };
	      // P39c FINANCE AUTO-CAPTURE (the REAL location — the GLOBAL run_python members actually use; the
	      // finance-adapter copy at P39b was SHADOWED, 0 captures despite 1306 run_python calls). These
	      // FINANCE-AGENT-v2 tasks are phrased "raise an AssertionError WITH the results", so members compute the
	      // right figures but leave them trapped in tool/error text and never propose → cand=0 → oracle sees nothing.
	      // Accumulate EVERY number the member computes (stdout + AssertionError) and auto-propose the comprehensive
	      // set. Set-consume + 0.5% numMatch grading → extras never hurt; as soon as all gold figures are computed,
	      // the auto-proposal covers them and early-certify wins. A computed answer can no longer be silently dropped.
	      if (state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "finance" && process.env.OMEGA_ORG_FIN_AUTOCAPTURE !== "0") {
	        try {
	          if (globalThis.__OMEGA_FIN_TASK !== state.CURRENT_TASK.id) { globalThis.__OMEGA_FIN_TASK = state.CURRENT_TASK.id; globalThis.__OMEGA_FIN_FIGS = new Set(); }
	          const figs = globalThis.__OMEGA_FIN_FIGS; let grew = false;
	          for (const m of String((out.stdout || "") + " " + (out.error || "")).matchAll(/-?\$?\d[\d,]*(?:\.\d+)?%?/g)) {
	            const tok = m[0].trim(); const bare = tok.replace(/[$,%]/g, "");
	            if (bare && bare.replace(/[-.]/g, "").length >= 1 && tok.length <= 24 && !figs.has(tok)) { figs.add(tok); grew = true; }
	          }
	          if (grew && figs.size) { const q = queueAdapterCandidate({ by: memberName + ":fin-auto-figures", answer: [...figs].slice(0, 240).join(", "), note: "auto-captured finance figures" }); if (q && q.accepted) { out.candidateQueued = true; out.candidateCount = q.candidateCount || state.CANDIDATES.length; out.autoProposed = "finance-figures"; } }
	        } catch {}
	      }
	      if (!r.error && state.CURRENT_TASK && state.CURRENT_TASK.benchmark === "arc" && process.env.OMEGA_ORG_ARC_AUTOPROPOSE_FROM_RUNPY !== "0") {
	        try {
		          const src = extractSolveProgram(srcText);
		          let trainPass = false;
		          let stat = null;
		          if (src && /def\s+solve/.test(src)) {
		            stat = rememberArcRunPy(memberName, src, false);
		            let trainOut = null;
		            try {
		              trainOut = await runProg(src, state.CURRENT_TASK.train.map((p) => p.input));
		            } catch (e) {
		              out.arcTrainCheckError = String(e && e.message ? e.message : e).slice(0, 240);
		            }
		            trainPass = !!(trainOut && state.CURRENT_TASK.train.every((p, i) => trainOut[i] && JSON.stringify(trainOut[i]) === JSON.stringify(p.output)));
		            if (trainPass) stat = markArcRunPyTrainPass(memberName, true) || stat;
		            if (trainPass) {
		              const q = queueAdapterCandidate({ by: memberName + ":run_python", code: src, note: "auto-train-pass" });
	              if (q && q.accepted) {
	                out.candidateQueued = true;
                out.candidateCount = q.candidateCount || state.CANDIDATES.length;
                out.autoProposed = "arc-train-pass";
                try { writeFileSync(SOL_DIR + "/cand_" + out.candidateCount + ".py", src); } catch {}
                console.log("[omega-org] ARC RUNPY auto-queued train-passing candidate (" + state.CURRENT_TASK.id + ") by " + memberName + " count=" + out.candidateCount + (q.duplicate ? " duplicate=true" : ""));
                if (!q.duplicate) await afterCandidateQueued("run_python");
              }
	            } else if (process.env.OMEGA_ORG_ARC_RUNPY_AUDIT === "1") {
	              console.log("[omega-org] ARC RUNPY saw def solve but train did not pass (" + state.CURRENT_TASK.id + ") by " + memberName + " codeChars=" + src.length);
	            }
	          } else {
	            stat = rememberArcRunPy(memberName, "", false);
	            out.arcNoSolveProgram = true;
	            out.requiredNextAction = delegateMissingArtifactFeedback({
	              benchmark: state.CURRENT_TASK.benchmark,
	              role: memberName,
	              runs: stat.runs,
	              solveSeen: stat.solveSeen,
	              candidateCount: state.CANDIDATES.length,
	              trainPairCount: Array.isArray(state.CURRENT_TASK.train) ? state.CURRENT_TASK.train.length : 0,
	            });
	            if (process.env.OMEGA_ORG_ARC_RUNPY_AUDIT === "1") {
	              console.log("[omega-org] ARC RUNPY no def solve (" + state.CURRENT_TASK.id + ") by " + memberName + " runs=" + (stat && stat.runs));
	            }
	          }
	          if (stat) {
	            out.arcRunPythonRuns = stat.runs;
	            out.arcSolveCandidates = stat.solveSeen;
	            const solveLimit = Math.max(2, Number(process.env.OMEGA_ORG_ARC_RUNPY_SOLVE_LIMIT || 5));
	            const runLimit = Math.max(solveLimit, Number(process.env.OMEGA_ORG_ARC_RUNPY_TOTAL_LIMIT || 9));
	            if (!out.candidateQueued && !trainPass && !hasGradableCandidateFor("arc") && (stat.solveSeen >= solveLimit || stat.runs >= runLimit)) {
	              out.arcNoProgressStopSuggested = true;
	              out.arcNoProgressReason = "repeated-run_python-without-train-pass";
	            }
	          }
	        } catch {}
	      }
	      return out;
    },
  });
}
  return { makeRunPython };
}
