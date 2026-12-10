import { resolve } from "node:path";

export const RSI_COMPONENT_PROOF_OUTPUT = ".omega/experiments/rsi-component-proof";

function resolveFromRepository(repositoryRoot, value) {
  return resolve(repositoryRoot, String(value || ""));
}

export function resolveRsiProofLayout({
  env = process.env,
  repositoryRoot = process.cwd(),
} = {}) {
  const outputRoot = resolveFromRepository(
    repositoryRoot,
    env.OMEGA_RSI_PROOF_ROOT || RSI_COMPONENT_PROOF_OUTPUT,
  );
  const runtimeRoot = resolveFromRepository(
    repositoryRoot,
    env.OMEGA_RSI_PROOF_RUNTIME_ROOT || env.OMEGA_CANONICAL_RUNS || resolve(outputRoot, "runtime"),
  );
  const brainRoot = resolveFromRepository(
    repositoryRoot,
    env.OMEGA_BRAIN_DIR || resolve(runtimeRoot, "omega-brain"),
  );
  const contextRoot = resolveFromRepository(
    repositoryRoot,
    env.OMEGA_CTX || resolve(outputRoot, "context"),
  );

  return {
    outputRoot,
    runtimeRoot,
    brainRoot,
    contextRoot,
    csv: (name) => resolve(outputRoot, name),
    runtime: (name) => resolve(runtimeRoot, name),
    brain: (name) => resolve(brainRoot, name),
    context: (name) => resolve(contextRoot, name),
  };
}

export function runRsiProofLayoutSelftest() {
  const layout = resolveRsiProofLayout({
    env: {},
    repositoryRoot: "/repo",
  });
  const overridden = resolveRsiProofLayout({
    env: {
      OMEGA_RSI_PROOF_ROOT: "artifacts/proof",
      OMEGA_CANONICAL_RUNS: "artifacts/runtime",
      OMEGA_BRAIN_DIR: "artifacts/brain",
    },
    repositoryRoot: "/repo",
  });
  const checks = [
    layout.outputRoot === "/repo/.omega/experiments/rsi-component-proof",
    layout.runtimeRoot === "/repo/.omega/experiments/rsi-component-proof/runtime",
    layout.brainRoot === "/repo/.omega/experiments/rsi-component-proof/runtime/omega-brain",
    overridden.runtimeRoot === "/repo/artifacts/runtime",
    overridden.brainRoot === "/repo/artifacts/brain",
  ];
  console.log("[rsi-proof-layout-selftest] " + checks.filter(Boolean).length + " pass / " + checks.filter((value) => !value).length + " fail");
  return checks.every(Boolean);
}

if (process.argv.includes("--selftest") && /proof-layout\.mjs$/.test(process.argv[1] || "")) {
  process.exitCode = runRsiProofLayoutSelftest() ? 0 : 1;
}
