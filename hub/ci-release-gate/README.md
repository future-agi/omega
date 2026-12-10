# A CI release gate for an agent

## What it does

An agent kept as files (`agent/omega.agent.json` and an eval suite) goes through the gate a CI job would run: the release contract policy, the eval suite, a framework bundle and its check, a health probe of the deployed agent, a release record, and a promotion to production. The gate stops at the first step that fails. Then it rolls the promoted release back, and runs once more with a stricter suite to show where a failing eval stops it.

## Run it with no key

```bash
omega hub run ci-release-gate
```

Every command is the real omega CLI running on its built-in echo model, and the deployment is a local HTTP server. The recipe needs the `omega` CLI from this checkout (`pnpm build`) and has no live mode.

It prints:

```text
gate: agent/ with omega.eval.json
  PASS  contract     exit 0  Omega agent contract: ready
  PASS  eval         exit 0  2/2 cases passed, score 1.000
  PASS  bundle       exit 0  Framework bundle written: .omega/framework/app/omega.framework.json (4 file(s), 0 error(s), 0 warning(s))
  PASS  bundle-check exit 0  passed=true, 0 error(s)
  PASS  deployment   exit 0  target ready, health 200
  PASS  release      exit 0  <redacted> ready development
  PASS  promote      exit 0  <redacted> promoted production
  => gate passed

rollback: <redacted> -> <redacted> rolled_back (rolledBackFromReleaseId <redacted>)
release store: <redacted> ready, <redacted> promoted, <redacted> rolled_back

gate: the same agent with stricter.eval.json
  PASS  contract     exit 0  Omega agent contract: ready
  FAIL  eval         exit 1  1/2 cases passed, score 0.833
  => gate FAILED
```

## How it works

- `runReleaseGate` in `main.mjs` runs each command in a child process with a throwaway HOME and prints one line per step.
- `agent/` holds the agent, `omega.eval.json` and a `stricter.eval.json` that fails on purpose.
- `rollback` returns the promoted release to the previous one.
- Set `OMEGA_BIN` to run a different CLI build.
- Teaching version with more detail: cookbook recipe 54 in the Omega repository.

## Make it yours

- Put your own agent files in `agent/` and write an eval that states what must stay true.
- Copy the steps into your CI system, one command per step.

After a change, run the test and record the demo again:

```bash
omega hub check ci-release-gate --record
```
