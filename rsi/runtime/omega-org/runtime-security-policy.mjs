import { fileURLToPath } from "node:url";

export const RUNTIME_SECURITY_POLICY_PROTOCOL = "omega-runtime-security-policy/v1";

export function toolDefinitionName(entry) {
  return String(entry && (entry.name || (entry.spec && entry.spec.name)) || "");
}

export function createRuntimeSecurityPolicy({ smoke = false, env = process.env } = {}) {
  const hostPythonEnabled = !!smoke || (
    env.OMEGA_ALLOW_HOST_PYTHON === "1" &&
    env.OMEGA_UNSAFE_HOST_PYTHON === "1"
  );
  const forgeSandboxEnabled = !smoke &&
    env.OMEGA_FORGE_SANDBOX === "1" &&
    env.OMEGA_FORGE_UNSAFE_LOCAL_SANDBOX === "1";
  const forgeCodeExecutionEnabled = !!smoke || (
    env.OMEGA_FORGE_CODE_EXECUTION === "1" &&
    env.OMEGA_FORGE_UNSAFE_IN_PROCESS === "1"
  );

  return Object.freeze({
    protocol: RUNTIME_SECURITY_POLICY_PROTOCOL,
    hostPythonEnabled,
    forgeSandboxEnabled,
    forgeCodeExecutionEnabled,
    hostPythonExecutionAllowed(benchmark) {
      if (smoke) return true;
      if (["matrix", "swe", "tb2"].includes(String(benchmark || "").toLowerCase())) return false;
      return hostPythonEnabled;
    },
    filterHostPythonTools(tools, allowed) {
      const list = Array.isArray(tools) ? tools : [];
      return allowed ? list : list.filter((entry) => toolDefinitionName(entry) !== "run_python");
    },
  });
}

export function runRuntimeSecurityPolicyModuleSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass++;
    else {
      fail++;
      console.error("[runtime-security-policy-module-selftest] FAIL " + name);
    }
  };
  const defaultPolicy = createRuntimeSecurityPolicy({ env: {} });
  ok("host Python defaults off", defaultPolicy.hostPythonEnabled === false);
  ok("forge sandbox defaults off", defaultPolicy.forgeSandboxEnabled === false);
  ok("forge compilation defaults off", defaultPolicy.forgeCodeExecutionEnabled === false);
  ok("heavy and Matrix lanes reject host Python", ["matrix", "swe", "tb2"].every((bench) => !defaultPolicy.hostPythonExecutionAllowed(bench)));
  ok("disabled policy removes host Python tool", defaultPolicy.filterHostPythonTools([{ name: "run_python" }, { name: "safe" }], false).map(toolDefinitionName).join(",") === "safe");
  const optedIn = createRuntimeSecurityPolicy({ env: {
    OMEGA_ALLOW_HOST_PYTHON: "1",
    OMEGA_UNSAFE_HOST_PYTHON: "1",
    OMEGA_FORGE_SANDBOX: "1",
    OMEGA_FORGE_UNSAFE_LOCAL_SANDBOX: "1",
    OMEGA_FORGE_CODE_EXECUTION: "1",
    OMEGA_FORGE_UNSAFE_IN_PROCESS: "1",
  } });
  ok("double opt-ins enable research execution", optedIn.hostPythonEnabled && optedIn.forgeSandboxEnabled && optedIn.forgeCodeExecutionEnabled);
  ok("heavy lanes remain blocked after opt-in", ["matrix", "swe", "tb2"].every((bench) => !optedIn.hostPythonExecutionAllowed(bench)));
  console.log("[runtime-security-policy-module-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runRuntimeSecurityPolicyModuleSelftest() ? 0 : 1;
}
