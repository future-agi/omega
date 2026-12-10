// The ctx files omega-org.mjs loads for the AGENT side of a run, and the launch variable that overrides each path. The runner reads its
// two helpers through this one table, and the candidate lane's staged ctx (components/runner-ctx.mjs) stages exactly these and nothing
// else, so the allowlist is what the runner loads rather than a second hand-kept list. Grader, reference, checksum and gate-record files
// are never in it: the firewall and gate constants keep deciding those.
export const AGENT_CTX_FILES = Object.freeze({
  arcExec: Object.freeze({ env: "OMEGA_ARC_EXEC", file: "arc_exec.py" }),
  sandboxPreamble: Object.freeze({ env: "OMEGA_SANDBOX_PREAMBLE", file: "sandbox_preamble.py" })
});

// The internal candidate mode of omega-org.mjs (known issue #84, lead ruling 2026-11-20 item 1). Inside the behaviour sandbox the runner
// produces answers and ledger rows only: no grading client process, no population repo, no worktrees, no fleet pid files, no ledger
// outside the per-run tmp. The mode is ONE fixed launch argument. Its only setter is canary-sandbox.mjs runCandidateLane, which removes
// any copy a caller passed and appends this one to the sandboxed child's argv; it is not a flag of any command, never an environment
// variable, and no lane variable can carry it (behaviour-sandbox.mjs vets lane variables by name). A test scans the repository so the
// literal appears in no other file.
export const CANDIDATE_MODE_ARG = "--omega-gate-candidate-lane";
/** Is the runner started in candidate mode? An exact argv element: the one place omega-org.mjs reads it. */
export const isCandidateMode = (argv) => Array.isArray(argv) && argv.includes(CANDIDATE_MODE_ARG);
