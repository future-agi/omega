export const RELEASE_MODEL = "gpt-5.6-terra";
export const RELEASE_EFFORT = "xhigh";
export const REQUIRED_MODEL_ENV = "TUI_SIM_REQUIRED_MODEL";
export const REQUIRED_EFFORT_ENV = "TUI_SIM_REQUIRED_EFFORT";

function optionValues(args, name) {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === name) {
      const value = args[index + 1];
      if (value === undefined || String(value).startsWith("--")) {
        throw new Error(`${name} requires a value`);
      }
      values.push(String(value));
      index += 1;
    } else if (arg.startsWith(`${name}=`)) {
      values.push(arg.slice(name.length + 1));
    }
  }
  return values;
}

function singleModel(args) {
  const values = optionValues(args, "--model");
  if (values.length > 1) throw new Error("Omega arguments must select exactly one model");
  return values[0];
}

export function assertReleaseConfiguration(model, effort, omegaArgs = []) {
  const selectedModel = String(model ?? "").trim();
  const selectedEffort = String(effort ?? "").trim().toLowerCase();
  const argumentModel = singleModel(omegaArgs);
  if (selectedModel !== RELEASE_MODEL) {
    throw new Error(`release harness requires model ${RELEASE_MODEL}; received ${selectedModel || "none"}`);
  }
  if (selectedEffort !== RELEASE_EFFORT) {
    throw new Error(`release harness requires effort ${RELEASE_EFFORT}; received ${selectedEffort || "none"}`);
  }
  if (argumentModel !== undefined && argumentModel !== selectedModel) {
    throw new Error(`Omega arguments override release model ${selectedModel} with ${argumentModel}`);
  }
  return { model: selectedModel, effort: selectedEffort };
}

export function assertRequiredModelPolicy(omegaArgs, env = process.env) {
  const requiredModel = String(env[REQUIRED_MODEL_ENV] ?? "").trim();
  const requiredEffort = String(env[REQUIRED_EFFORT_ENV] ?? "").trim().toLowerCase();
  const model = singleModel(omegaArgs);
  const effort = String(env.TUI_SIM_EFFORT ?? "").trim().toLowerCase();

  if (requiredModel.length > 0 && model !== requiredModel) {
    throw new Error(`live harness requires explicit --model ${requiredModel}; received ${model ?? "none"}`);
  }
  if (requiredEffort.length > 0 && effort !== requiredEffort) {
    throw new Error(`live harness requires TUI_SIM_EFFORT=${requiredEffort}; received ${effort || "none"}`);
  }
  return {
    enforced: requiredModel.length > 0 || requiredEffort.length > 0,
    ...(model !== undefined ? { model } : {}),
    ...(effort.length > 0 ? { effort } : {}),
  };
}
